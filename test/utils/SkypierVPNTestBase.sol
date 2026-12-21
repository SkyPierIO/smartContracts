// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {SkypierVPN} from "../../src/SkypierVPN.sol";
import {ISkypierVPN, SECP256K1_PEER_ID_PREFIX} from "../../src/interfaces/ISkypierVPN.sol";
import {Roles} from "../../src/lib/Roles.sol";

/// @notice Deploys SkypierVPN behind an ERC-1967 proxy with the Safe as admin, whitelists two operators and
/// grants one staff validator, as the Safe will after deployment.
/// @dev The implementation is deployed from the compiled artifact with deployCode, not `new`, so its bytecode isn't
/// embedded in every test contract (the 49,152-byte initcode limit). Node keys are forge wallets: the PeerID is
/// built from the wallet's public key the way libp2p builds it, and the node signs with the wallet's private key.
abstract contract SkypierVPNTestBase is Test {
    uint256 internal constant T0 = 1_800_000_000;
    /// @dev secp256k1 field prime p and group order n.
    uint256 internal constant P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    address internal safe = makeAddr("safe");
    address internal alice = makeAddr("alice"); // operator
    address internal bob = makeAddr("bob"); // operator
    address internal val = makeAddr("validator"); // staff validator
    address internal stranger = makeAddr("stranger");

    Vm.Wallet internal nodeA;
    Vm.Wallet internal nodeB;
    Vm.Wallet internal nodeC;

    SkypierVPN internal vpn;

    function setUp() public virtual {
        vm.warp(T0);
        vpn = _deployVpn(safe);
        vm.startPrank(safe);
        vpn.grantRole(Roles.OPERATOR_ROLE, alice);
        vpn.grantRole(Roles.OPERATOR_ROLE, bob);
        vpn.grantRole(Roles.VALIDATOR_ROLE, val);
        vm.stopPrank();
        nodeA = vm.createWallet("nodeA");
        nodeB = vm.createWallet("nodeB");
        nodeC = vm.createWallet("nodeC");
    }

    // ------------------------------------------------------------------ deployment

    function _deployVpn(address admin) internal returns (SkypierVPN) {
        return SkypierVPN(address(new ERC1967Proxy(_newVpnImpl(), abi.encodeCall(SkypierVPN.initialize, (admin)))));
    }

    /// @dev A fresh, uninitialized SkypierVPN implementation.
    function _newVpnImpl() internal returns (address) {
        return deployCode("SkypierVPN.sol:SkypierVPN");
    }

    // ------------------------------------------------------------------ node keys

    /// @dev The binary libp2p PeerID of a secp256k1 key: prefix, then the compressed key (0x02 even y, 0x03 odd).
    function _peerId(Vm.Wallet memory w) internal pure returns (bytes memory) {
        return _peerIdFromXY(w.publicKeyX, w.publicKeyY);
    }

    function _peerIdFromXY(uint256 x, uint256 y) internal pure returns (bytes memory) {
        return abi.encodePacked(SECP256K1_PEER_ID_PREFIX, uint8(y & 1 == 0 ? 0x02 : 0x03), bytes32(x));
    }

    function _y(Vm.Wallet memory w) internal pure returns (bytes32) {
        return bytes32(w.publicKeyY);
    }

    function _nodeId(Vm.Wallet memory w) internal pure returns (bytes32) {
        return keccak256(_peerId(w));
    }

    /// @dev The node key's 65-byte Ethereum-style signature (r, s, v) over the registration digest for `operator`.
    function _sign(Vm.Wallet memory w, address operator) internal view returns (bytes memory) {
        return _signDigest(w.privateKey, vpn.registrationDigest(operator, _peerId(w)));
    }

    function _signDigest(uint256 privateKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------------ actions

    function _register(address operator, Vm.Wallet memory w) internal returns (bytes32) {
        return _register(operator, w, address(0));
    }

    function _register(address operator, Vm.Wallet memory w, address referrer) internal returns (bytes32) {
        bytes memory peerId = _peerId(w);
        bytes memory sig = _sign(w, operator);
        vm.prank(operator);
        return vpn.registerNode(peerId, referrer, _y(w), sig);
    }

    function _validate(bytes32 nodeId) internal {
        vm.prank(val);
        vpn.validateNode(nodeId);
    }

    function _deactivate(address by, bytes32 nodeId) internal {
        vm.prank(by);
        vpn.deactivateNode(nodeId);
    }

    /// @dev Registers and validates a node for `operator`.
    function _live(address operator, Vm.Wallet memory w) internal returns (bytes32 nodeId) {
        nodeId = _register(operator, w);
        _validate(nodeId);
    }

    function _revokeOperator(address operator) internal {
        vm.prank(safe);
        vpn.revokeRole(Roles.OPERATOR_ROLE, operator);
    }

    function _grantOperator(address operator) internal {
        vm.prank(safe);
        vpn.grantRole(Roles.OPERATOR_ROLE, operator);
    }

    function _status(bytes32 nodeId) internal view returns (ISkypierVPN.NodeStatus) {
        return vpn.nodeOf(nodeId).status;
    }

    function _unauthorized(address account, bytes32 role) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, account, role);
    }
}
