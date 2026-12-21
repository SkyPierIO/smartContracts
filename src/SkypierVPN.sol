// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {
    ISkypierVPN,
    REGISTER_NODE_TYPEHASH,
    SECP256K1_PEER_ID_LENGTH,
    SECP256K1_PEER_ID_PREFIX
} from "./interfaces/ISkypierVPN.sol";
import {Roles} from "./lib/Roles.sol";
import {SkypierVPNStorage} from "./lib/storage/SkypierVPNStorage.sol";

/// @title SkypierVPN
/// @notice The VPN node registry: the operator whitelist, node registration with the node key's consent,
/// validation by someone other than the operator, and which nodes count as operational for payouts.
/// @dev UUPS upgradeable. All of this contract's own state lives in the ERC-7201 namespace of {SkypierVPNStorage};
/// roles and the EIP-712 domain live in OpenZeppelin's namespaces. No pause and no external calls, so no
/// reentrancy guard.
///
/// Rules this implementation keeps on every path:
/// - A node's operator and node key are written once, at its first registration, and never change.
/// - `validatedNodeCount[operator]` equals the number of the operator's nodes whose status is Validated.
/// - A node only becomes Validated while its operator holds OPERATOR_ROLE, and never by its own operator.
/// - The PeerID is never stored: the node id is its hash, and {NodeRegistered} carries the PeerID.
///
/// Roles are granted and revoked with AccessControl's own functions; this contract doesn't override `_grantRole`
/// or `_revokeRole`, so a later upgrade can hook SkypierMembership mints and burns there.
contract SkypierVPN is ISkypierVPN, AccessControlUpgradeable, EIP712Upgradeable, UUPSUpgradeable {
    /// @dev The secp256k1 field prime, 2^256 - 2^32 - 977.
    uint256 private constant SECP256K1_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets up the proxy: the EIP-712 domain ("SkypierVPN", "1") and the admin Safe's roles.
    /// @dev The admin gets DEFAULT_ADMIN_ROLE and UPGRADER_ROLE. It then grants OPERATOR_ROLE and VALIDATOR_ROLE.
    /// Reverts with {ZeroAddress} if `admin` is zero. Emits AccessControl's RoleGranted events.
    /// @param admin The admin Safe.
    function initialize(address admin) external initializer {
        if (admin == address(0)) revert ZeroAddress();
        __AccessControl_init();
        __EIP712_init("SkypierVPN", "1");
        _grantRole(Roles.DEFAULT_ADMIN_ROLE, admin);
        _grantRole(Roles.UPGRADER_ROLE, admin);
    }

    // ------------------------------------------------------------------ ISkypierVPN: state-changing

    /// @inheritdoc ISkypierVPN
    function registerNode(bytes calldata peerId, address referrer, bytes32 pubKeyY, bytes calldata nodeSignature)
        external
        returns (bytes32 nodeId)
    {
        address operator = _msgSender();
        if (!hasRole(Roles.OPERATOR_ROLE, operator)) revert NotWhitelisted(operator);

        address nodeKey = _consentingNodeKey(operator, peerId, pubKeyY, nodeSignature);

        nodeId = keccak256(peerId);
        _setPending(nodeId, operator, nodeKey);
        emit NodeRegistered(nodeId, operator, peerId, nodeKey);
        _recordReferrer(operator, referrer);
    }

    /// @inheritdoc ISkypierVPN
    function validateNode(bytes32 nodeId) external onlyRole(Roles.VALIDATOR_ROLE) {
        address validator = _msgSender();
        SkypierVPNStorage.Layout storage l = SkypierVPNStorage.layout();
        Node storage node = _existingNode(l, nodeId);
        if (node.status != NodeStatus.Pending) revert InvalidStatus(nodeId, node.status);
        address operator = node.operator;
        if (operator == validator) revert SelfValidation(nodeId);
        if (!hasRole(Roles.OPERATOR_ROLE, operator)) revert NotWhitelisted(operator);

        node.status = NodeStatus.Validated;
        node.validatedAt = SafeCast.toUint48(block.timestamp);
        node.validator = validator;
        ++l.validatedNodeCount[operator];
        emit NodeValidated(nodeId, operator, validator);
    }

    /// @inheritdoc ISkypierVPN
    function deactivateNode(bytes32 nodeId) external {
        address caller = _msgSender();
        SkypierVPNStorage.Layout storage l = SkypierVPNStorage.layout();
        Node storage node = _existingNode(l, nodeId);
        address operator = node.operator;
        if (caller != operator && !hasRole(Roles.DEFAULT_ADMIN_ROLE, caller)) revert NotNodeOperator(nodeId, caller);
        NodeStatus status = node.status;
        if (status != NodeStatus.Pending && status != NodeStatus.Validated) revert InvalidStatus(nodeId, status);

        if (status == NodeStatus.Validated) --l.validatedNodeCount[operator];
        node.status = NodeStatus.Deactivated;
        node.deactivatedAt = SafeCast.toUint48(block.timestamp);
        emit NodeDeactivated(nodeId, operator, caller);
    }

    // ------------------------------------------------------------------ ISkypierVPN: views

    /// @inheritdoc ISkypierVPN
    function nodeOf(bytes32 nodeId) external view returns (Node memory) {
        return SkypierVPNStorage.layout().nodes[nodeId];
    }

    /// @inheritdoc ISkypierVPN
    function isOperational(bytes32 nodeId) external view returns (bool) {
        Node storage node = SkypierVPNStorage.layout().nodes[nodeId];
        return node.status == NodeStatus.Validated && hasRole(Roles.OPERATOR_ROLE, node.operator);
    }

    /// @inheritdoc ISkypierVPN
    function validatedNodeCount(address operator) external view returns (uint256) {
        return SkypierVPNStorage.layout().validatedNodeCount[operator];
    }

    /// @inheritdoc ISkypierVPN
    function isOperatorActive(address operator) external view returns (bool) {
        return hasRole(Roles.OPERATOR_ROLE, operator) && SkypierVPNStorage.layout().validatedNodeCount[operator] != 0;
    }

    /// @inheritdoc ISkypierVPN
    function operatorReferrerOf(address operator) external view returns (address) {
        return SkypierVPNStorage.layout().operators[operator].referrer;
    }

    /// @inheritdoc ISkypierVPN
    function registrationDigest(address operator, bytes calldata peerId) external view returns (bytes32) {
        return _registrationDigest(operator, peerId);
    }

    /// @inheritdoc ISkypierVPN
    function nodeIdOf(bytes calldata peerId) external pure returns (bytes32) {
        return keccak256(peerId);
    }

    // ------------------------------------------------------------------ ERC-165

    /// @notice ERC-165: AccessControl and ISkypierVPN.
    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(ISkypierVPN).interfaceId || super.supportsInterface(interfaceId);
    }

    // ------------------------------------------------------------------ internal

    /// @dev Only UPGRADER_ROLE (the admin Safe) can upgrade.
    function _authorizeUpgrade(address) internal override onlyRole(Roles.UPGRADER_ROLE) {}

    /// @dev The EIP-712 digest of RegisterNode(operator, peerId); `bytes` is hashed, as EIP-712 requires.
    function _registrationDigest(address operator, bytes calldata peerId) private view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(REGISTER_NODE_TYPEHASH, operator, keccak256(peerId))));
    }

    /// @dev Makes the node Pending for `operator`: a new PeerID, or one this operator deactivated. Writes the
    /// operator and node key only the first time. Reverts with {PeerIdTaken} or {InvalidStatus}.
    function _setPending(bytes32 nodeId, address operator, address nodeKey) private {
        Node storage node = SkypierVPNStorage.layout().nodes[nodeId];
        NodeStatus status = node.status;
        if (status == NodeStatus.None) {
            node.operator = operator;
            node.nodeKey = nodeKey;
        } else {
            if (node.operator != operator) revert PeerIdTaken(nodeId, node.operator);
            if (status != NodeStatus.Deactivated) revert InvalidStatus(nodeId, status);
        }
        node.status = NodeStatus.Pending;
        node.registeredAt = SafeCast.toUint48(block.timestamp);
        node.validatedAt = 0;
        node.validator = address(0);
    }

    /// @dev On the operator's first registration, marks it registered and records a non-zero referrer. Later
    /// calls change nothing. Reverts with {SelfReferral} if the operator names itself the first time.
    function _recordReferrer(address operator, address referrer) private {
        SkypierVPNStorage.OperatorRecord storage record = SkypierVPNStorage.layout().operators[operator];
        if (record.registered) return;
        if (referrer == operator) revert SelfReferral();
        record.registered = true;
        if (referrer != address(0)) {
            record.referrer = referrer;
            emit OperatorReferrerRecorded(operator, referrer);
        }
    }

    /// @dev The node key's address, once `pubKeyY` is shown to complete the key in `peerId` and `nodeSignature` is
    /// that key's signature over the registration digest for `operator`. Reverts with {InvalidPeerId},
    /// {InvalidNodeKey} or {InvalidNodeSignature}.
    function _consentingNodeKey(address operator, bytes calldata peerId, bytes32 pubKeyY, bytes calldata nodeSignature)
        private
        view
        returns (address nodeKey)
    {
        nodeKey = _nodeKeyAddress(peerId, pubKeyY);
        // On success `err` is NoError and `errArg` is zero; checking all three leaves no return value ignored.
        (address signer, ECDSA.RecoverError err, bytes32 errArg) =
            ECDSA.tryRecoverCalldata(_registrationDigest(operator, peerId), nodeSignature);
        if (err != ECDSA.RecoverError.NoError || errArg != bytes32(0) || signer != nodeKey) {
            revert InvalidNodeSignature();
        }
    }

    /// @dev Checks that `peerId` is a secp256k1 PeerID and that `pubKeyY` completes its key, and returns the key's
    /// Ethereum-style address, keccak256(x, y). Reverts with {InvalidPeerId} or {InvalidNodeKey}.
    function _nodeKeyAddress(bytes calldata peerId, bytes32 pubKeyY) private pure returns (address) {
        if (peerId.length != SECP256K1_PEER_ID_LENGTH || bytes6(peerId[:6]) != SECP256K1_PEER_ID_PREFIX) {
            revert InvalidPeerId();
        }
        uint8 keyPrefix = uint8(peerId[6]);
        if (keyPrefix != 0x02 && keyPrefix != 0x03) revert InvalidPeerId();

        uint256 x = uint256(bytes32(peerId[7:]));
        uint256 y = uint256(pubKeyY);
        if (x >= SECP256K1_P || y >= SECP256K1_P || (y & 1) != (keyPrefix & 1)) revert InvalidNodeKey();
        // On the curve: y^2 = x^3 + 7 (mod p).
        uint256 x3 = mulmod(mulmod(x, x, SECP256K1_P), x, SECP256K1_P);
        if (mulmod(y, y, SECP256K1_P) != addmod(x3, 7, SECP256K1_P)) revert InvalidNodeKey();

        return address(uint160(uint256(keccak256(abi.encode(x, y)))));
    }

    /// @dev The node's record, or {UnknownNode} if no node has this id.
    function _existingNode(SkypierVPNStorage.Layout storage l, bytes32 nodeId)
        private
        view
        returns (Node storage node)
    {
        node = l.nodes[nodeId];
        if (node.status == NodeStatus.None) revert UnknownNode(nodeId);
    }
}
