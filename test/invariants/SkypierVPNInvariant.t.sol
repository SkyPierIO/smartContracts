// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {SkypierVPN} from "../../src/SkypierVPN.sol";
import {ISkypierVPN, SECP256K1_PEER_ID_PREFIX} from "../../src/interfaces/ISkypierVPN.sol";
import {Roles} from "../../src/lib/Roles.sol";

/// @notice Drives SkypierVPN with random registrations, validations, deactivations, whitelist changes and time
/// passing, among three operators (one of them also a validator), one staff validator and six node keys.
/// @dev Every call's outcome is predicted from state read before it; an unexpected success or a revert with another
/// error is counted in `unexpectedReverts`. A second model of the registry is built only from the events each call
/// emits (SkypierVPN's four events plus RoleGranted and RoleRevoked) and the block time, as the payout script will
/// build it; the invariants check that it always matches the contract, including how long each operator was active.
/// Read state before `vm.prank`: a prank applies to the next call, view calls included.
contract SkypierVPNHandler is Test {
    uint256 internal constant KEYS = 6;

    SkypierVPN public immutable vpn;
    address public immutable safe;
    address public immutable val = makeAddr("inv-validator");
    address public immutable stranger = makeAddr("inv-stranger");
    address[3] public operators = [makeAddr("inv-op0"), makeAddr("inv-op1"), makeAddr("inv-opValidator")];
    Vm.Wallet[KEYS] internal keys;

    // Ghosts from successful calls.
    mapping(bytes32 nodeId => address operator) public firstOperator;
    mapping(address operator => bool registered) public registeredOnce;

    // The model built from events only.
    mapping(bytes32 nodeId => address operator) public eventOperator;
    mapping(bytes32 nodeId => ISkypierVPN.NodeStatus status) public eventStatus;
    mapping(address operator => bool whitelisted) public eventWhitelisted;
    mapping(address operator => uint256 count) public eventValidatedCount;
    mapping(address operator => address referrer) public eventReferrer;
    mapping(address operator => uint256 count) public eventReferrerCount;
    mapping(bytes32 nodeId => uint256 time) public eventRegisteredAt;
    mapping(bytes32 nodeId => uint256 time) public eventValidatedAt;
    mapping(bytes32 nodeId => uint256 time) public eventDeactivatedAt;
    mapping(bytes32 nodeId => address validator) public eventValidator;
    mapping(bytes32 nodeId => address nodeKey) public eventNodeKey;

    // How long each operator was active: closed intervals from the events, and the contract's own answer sampled
    // at every time step.
    mapping(address operator => uint256 time) internal _activeSince;
    mapping(address operator => uint256 secs) internal _closedActiveSeconds;
    mapping(address operator => uint256 secs) public sampledActiveSeconds;

    uint256 public unexpectedReverts;
    uint256 public registrations;
    uint256 public reRegistrations;
    uint256 public validations;
    uint256 public deactivations;
    uint256 public roleChanges;
    uint256 public refusals;

    constructor(SkypierVPN vpn_, address safe_) {
        vpn = vpn_;
        safe = safe_;
        for (uint256 i; i < KEYS; ++i) {
            keys[i] = vm.createWallet(string.concat("inv-node", vm.toString(i)));
        }
        vm.recordLogs();
        vm.startPrank(safe_);
        for (uint256 i; i < operators.length; ++i) {
            vpn_.grantRole(Roles.OPERATOR_ROLE, operators[i]);
        }
        vpn_.grantRole(Roles.VALIDATOR_ROLE, val);
        vpn_.grantRole(Roles.VALIDATOR_ROLE, operators[2]);
        vm.stopPrank();
        _applyLogs();
    }

    // ------------------------------------------------------------------ actions

    function register(uint256 opSeed, uint256 keySeed, uint256 referrerSeed) external {
        Vm.Wallet memory w = keys[keySeed % KEYS];
        address[5] memory referrers = [address(0), operators[0], operators[1], operators[2], stranger];
        address referrer = referrers[referrerSeed % referrers.length];
        bytes memory peerId = peerIdOf(keySeed);
        bytes32 nodeId = keccak256(peerId);

        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        // Half the calls for a taken PeerID come from its operator, so that re-registrations happen often.
        bool byOwner = node.operator != address(0) && opSeed % 2 == 0;
        address op = byOwner ? node.operator : operators[opSeed % operators.length];
        bytes memory expected;
        if (!vpn.hasRole(Roles.OPERATOR_ROLE, op)) {
            expected = abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, op);
        } else if (node.status != ISkypierVPN.NodeStatus.None && node.operator != op) {
            expected = abi.encodeWithSelector(ISkypierVPN.PeerIdTaken.selector, nodeId, node.operator);
        } else if (node.status == ISkypierVPN.NodeStatus.Pending || node.status == ISkypierVPN.NodeStatus.Validated) {
            expected = abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, node.status);
        } else if (!registeredOnce[op] && referrer == op) {
            expected = abi.encodeWithSelector(ISkypierVPN.SelfReferral.selector);
        }
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(w.privateKey, vpn.registrationDigest(op, peerId));

        vm.recordLogs();
        vm.prank(op);
        try vpn.registerNode(peerId, referrer, bytes32(w.publicKeyY), abi.encodePacked(r, s, v)) {
            if (expected.length != 0) unexpectedReverts++;
            if (node.status == ISkypierVPN.NodeStatus.None) {
                firstOperator[nodeId] = op;
                registrations++;
            } else {
                reRegistrations++;
            }
            registeredOnce[op] = true;
            _applyLogs();
        } catch (bytes memory reason) {
            _expectReason(reason, expected);
        }
    }

    function validate(uint256 callerSeed, uint256 keySeed) external {
        address[4] memory callers = [val, val, operators[2], stranger];
        address caller = callers[callerSeed % callers.length];
        bytes32 nodeId = keccak256(peerIdOf(keySeed));

        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        bytes memory expected;
        if (!vpn.hasRole(Roles.VALIDATOR_ROLE, caller)) {
            expected = abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, caller, Roles.VALIDATOR_ROLE
            );
        } else if (node.status == ISkypierVPN.NodeStatus.None) {
            expected = abi.encodeWithSelector(ISkypierVPN.UnknownNode.selector, nodeId);
        } else if (node.status != ISkypierVPN.NodeStatus.Pending) {
            expected = abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, node.status);
        } else if (node.operator == caller) {
            expected = abi.encodeWithSelector(ISkypierVPN.SelfValidation.selector, nodeId);
        } else if (!vpn.hasRole(Roles.OPERATOR_ROLE, node.operator)) {
            expected = abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, node.operator);
        }

        vm.recordLogs();
        vm.prank(caller);
        try vpn.validateNode(nodeId) {
            if (expected.length != 0) unexpectedReverts++;
            validations++;
            _applyLogs();
        } catch (bytes memory reason) {
            _expectReason(reason, expected);
        }
    }

    function deactivate(uint256 callerSeed, uint256 keySeed) external {
        bytes32 nodeId = keccak256(peerIdOf(keySeed));
        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        address otherOp = operators[(callerSeed / 4) % operators.length];
        address[4] memory callers = [node.operator, safe, otherOp, stranger];
        address caller = callers[callerSeed % callers.length];

        bytes memory expected;
        if (node.status == ISkypierVPN.NodeStatus.None) {
            expected = abi.encodeWithSelector(ISkypierVPN.UnknownNode.selector, nodeId);
        } else if (caller != node.operator && caller != safe) {
            expected = abi.encodeWithSelector(ISkypierVPN.NotNodeOperator.selector, nodeId, caller);
        } else if (node.status == ISkypierVPN.NodeStatus.Deactivated) {
            expected = abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, node.status);
        }

        vm.recordLogs();
        vm.prank(caller);
        try vpn.deactivateNode(nodeId) {
            if (expected.length != 0) unexpectedReverts++;
            deactivations++;
            _applyLogs();
        } catch (bytes memory reason) {
            _expectReason(reason, expected);
        }
    }

    /// @dev The Safe grants or revokes OPERATOR_ROLE, or the operator renounces it. Granting a held role or giving up
    /// a missing one changes nothing. Six calls in eight grant, so operators are whitelisted most of the time.
    function setOperator(uint256 opSeed, uint256 grantSeed) external {
        address op = operators[opSeed % operators.length];
        uint256 choice = grantSeed % 8;
        vm.recordLogs();
        vm.prank(choice == 1 ? op : safe);
        if (choice == 0) vpn.revokeRole(Roles.OPERATOR_ROLE, op);
        else if (choice == 1) vpn.renounceRole(Roles.OPERATOR_ROLE, op);
        else vpn.grantRole(Roles.OPERATOR_ROLE, op);
        roleChanges++;
        _applyLogs();
    }

    function warp(uint256 secs) external {
        secs = bound(secs, 1, 30 days);
        for (uint256 i; i < operators.length; ++i) {
            if (vpn.isOperatorActive(operators[i])) sampledActiveSeconds[operators[i]] += secs;
        }
        vm.warp(block.timestamp + secs);
    }

    // ------------------------------------------------------------------ the event model

    /// @dev Folds the events recorded since the last vm.recordLogs() into the model.
    function _applyLogs() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory log = logs[i];
            if (log.emitter != address(vpn)) continue;
            bytes32 topic = log.topics[0];
            if (topic == ISkypierVPN.NodeRegistered.selector) {
                bytes32 nodeId = log.topics[1];
                (bytes memory peerId, address nodeKey) = abi.decode(log.data, (bytes, address));
                if (keccak256(peerId) != nodeId) unexpectedReverts++; // the event must carry the PeerID
                eventOperator[nodeId] = _addr(log.topics[2]);
                eventStatus[nodeId] = ISkypierVPN.NodeStatus.Pending;
                eventNodeKey[nodeId] = nodeKey;
                eventRegisteredAt[nodeId] = block.timestamp;
                eventValidatedAt[nodeId] = 0;
                eventValidator[nodeId] = address(0);
            } else if (topic == ISkypierVPN.NodeValidated.selector) {
                bytes32 nodeId = log.topics[1];
                address operator = _addr(log.topics[2]);
                eventStatus[nodeId] = ISkypierVPN.NodeStatus.Validated;
                eventValidatedAt[nodeId] = block.timestamp;
                eventValidator[nodeId] = _addr(log.topics[3]);
                eventValidatedCount[operator]++;
                _trackActivity(operator);
            } else if (topic == ISkypierVPN.NodeDeactivated.selector) {
                bytes32 nodeId = log.topics[1];
                address operator = _addr(log.topics[2]);
                if (eventStatus[nodeId] == ISkypierVPN.NodeStatus.Validated) eventValidatedCount[operator]--;
                eventStatus[nodeId] = ISkypierVPN.NodeStatus.Deactivated;
                eventDeactivatedAt[nodeId] = block.timestamp;
                _trackActivity(operator);
            } else if (topic == ISkypierVPN.OperatorReferrerRecorded.selector) {
                eventReferrer[_addr(log.topics[1])] = _addr(log.topics[2]);
                eventReferrerCount[_addr(log.topics[1])]++;
            } else if (topic == IAccessControl.RoleGranted.selector && log.topics[1] == Roles.OPERATOR_ROLE) {
                eventWhitelisted[_addr(log.topics[2])] = true;
                _trackActivity(_addr(log.topics[2]));
            } else if (topic == IAccessControl.RoleRevoked.selector && log.topics[1] == Roles.OPERATOR_ROLE) {
                eventWhitelisted[_addr(log.topics[2])] = false;
                _trackActivity(_addr(log.topics[2]));
            }
        }
    }

    /// @dev Opens or closes the operator's active interval after an event that can change whether it is active.
    function _trackActivity(address op) internal {
        bool active = eventActive(op);
        uint256 since = _activeSince[op];
        if (active && since == 0) {
            _activeSince[op] = block.timestamp;
        } else if (!active && since != 0) {
            _closedActiveSeconds[op] += block.timestamp - since;
            _activeSince[op] = 0;
        }
    }

    /// @dev Seconds the operator has been active so far, from the events alone.
    function eventActiveSeconds(address op) external view returns (uint256) {
        uint256 since = _activeSince[op];
        return _closedActiveSeconds[op] + (since == 0 ? 0 : block.timestamp - since);
    }

    function eventActive(address op) public view returns (bool) {
        return eventWhitelisted[op] && eventValidatedCount[op] != 0;
    }

    function eventOperational(bytes32 nodeId) external view returns (bool) {
        return eventStatus[nodeId] == ISkypierVPN.NodeStatus.Validated && eventWhitelisted[eventOperator[nodeId]];
    }

    // ------------------------------------------------------------------ helpers

    function keyCount() external pure returns (uint256) {
        return KEYS;
    }

    function operatorAt(uint256 i) external view returns (address) {
        return operators[i];
    }

    /// @dev The Ethereum-style address of the k-th node key.
    function keyAddress(uint256 k) external view returns (address) {
        return keys[k].addr;
    }

    function peerIdOf(uint256 keySeed) public view returns (bytes memory) {
        Vm.Wallet memory w = keys[keySeed % KEYS];
        uint8 prefix = w.publicKeyY & 1 == 0 ? 0x02 : 0x03;
        return abi.encodePacked(SECP256K1_PEER_ID_PREFIX, prefix, bytes32(w.publicKeyX));
    }

    /// @dev Checks a revert against the predicted error and drops its recorded logs: forge records events from
    /// reverted calls too, while the chain (and the payout script) never sees them.
    function _expectReason(bytes memory reason, bytes memory expected) internal {
        if (expected.length == 0 || keccak256(reason) != keccak256(expected)) unexpectedReverts++;
        else refusals++;
        vm.getRecordedLogs();
    }

    function _addr(bytes32 topic) internal pure returns (address) {
        return address(uint160(uint256(topic)));
    }
}

/// @notice Checks that every handler action can reach its success path, so the invariants aren't tested on refusals
/// only.
contract SkypierVPNHandlerTest is Test {
    function test_Handler_EveryActionReachesItsSuccessPath() public {
        vm.warp(1_800_000_000);
        address safe = makeAddr("inv-safe");
        address impl = deployCode("SkypierVPN.sol:SkypierVPN");
        SkypierVPN vpn = SkypierVPN(address(new ERC1967Proxy(impl, abi.encodeCall(SkypierVPN.initialize, (safe)))));
        SkypierVPNHandler handler = new SkypierVPNHandler(vpn, safe);
        address op = handler.operatorAt(0);

        handler.register(0, 0, 4); // operator 0, key 0, referred by the stranger
        assertEq(handler.registrations(), 1);
        assertEq(handler.eventReferrer(op), vpn.operatorReferrerOf(op));
        assertTrue(vpn.operatorReferrerOf(op) != address(0));
        handler.validate(0, 0);
        assertEq(handler.validations(), 1);
        assertTrue(handler.eventActive(op));
        handler.warp(100);
        handler.setOperator(0, 0); // revoked by the Safe
        assertFalse(vpn.isOperatorActive(op));
        assertFalse(handler.eventActive(op));
        handler.warp(1000); // not counted
        handler.setOperator(0, 2); // granted: active again without a new NodeValidated
        assertTrue(vpn.isOperatorActive(op));
        handler.warp(20);
        assertEq(handler.eventActiveSeconds(op), 120);
        assertEq(handler.sampledActiveSeconds(op), 120);
        handler.setOperator(0, 1); // renounced by the operator
        assertFalse(vpn.isOperatorActive(op));
        assertFalse(handler.eventActive(op));
        handler.setOperator(0, 2);
        handler.deactivate(0, 0); // by the operator
        assertEq(handler.deactivations(), 1);
        handler.register(0, 0, 0);
        assertEq(handler.reRegistrations(), 1);
        handler.deactivate(1, 0); // by the Safe
        assertEq(handler.deactivations(), 2);
        assertEq(handler.refusals(), 0);
        assertEq(handler.unexpectedReverts(), 0);
    }
}

/// @notice Invariants over the handler's random sequences.
contract SkypierVPNInvariantTest is Test {
    SkypierVPN internal vpn;
    SkypierVPNHandler internal handler;
    address internal safe = makeAddr("inv-safe");

    function setUp() public {
        vm.warp(1_800_000_000);
        address impl = deployCode("SkypierVPN.sol:SkypierVPN");
        vpn = SkypierVPN(address(new ERC1967Proxy(impl, abi.encodeCall(SkypierVPN.initialize, (safe)))));
        handler = new SkypierVPNHandler(vpn, safe);
        targetContract(address(handler));
    }

    /// @dev Every call ended as predicted, and every NodeRegistered carried the PeerID of its node id.
    function invariant_NoUnexpectedReverts() public view {
        assertEq(handler.unexpectedReverts(), 0);
    }

    /// @dev validatedNodeCount equals the number of the operator's Validated nodes.
    function invariant_CountMatchesValidatedNodes() public view {
        for (uint256 o; o < 3; ++o) {
            address op = handler.operatorAt(o);
            uint256 count;
            for (uint256 k; k < handler.keyCount(); ++k) {
                ISkypierVPN.Node memory node = vpn.nodeOf(keccak256(handler.peerIdOf(k)));
                if (node.operator == op && node.status == ISkypierVPN.NodeStatus.Validated) count++;
            }
            assertEq(vpn.validatedNodeCount(op), count);
        }
    }

    /// @dev One operator per PeerID for life; the node key never changes.
    function invariant_OperatorAndKeyNeverChange() public view {
        for (uint256 k; k < handler.keyCount(); ++k) {
            bytes32 nodeId = keccak256(handler.peerIdOf(k));
            ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
            assertEq(node.operator, handler.firstOperator(nodeId));
            bool registered = node.status != ISkypierVPN.NodeStatus.None;
            assertEq(node.nodeKey, registered ? handler.keyAddress(k) : address(0));
        }
    }

    /// @dev No node is validated by its own operator.
    function invariant_NoSelfValidatedNode() public view {
        for (uint256 k; k < handler.keyCount(); ++k) {
            ISkypierVPN.Node memory node = vpn.nodeOf(keccak256(handler.peerIdOf(k)));
            if (node.status == ISkypierVPN.NodeStatus.Validated) {
                assertTrue(node.validator != node.operator);
                assertTrue(node.validator != address(0));
            }
        }
    }

    /// @dev isOperational and isOperatorActive follow their definitions.
    function invariant_ViewsMatchDefinitions() public view {
        for (uint256 k; k < handler.keyCount(); ++k) {
            bytes32 nodeId = keccak256(handler.peerIdOf(k));
            ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
            bool expected =
                node.status == ISkypierVPN.NodeStatus.Validated && vpn.hasRole(Roles.OPERATOR_ROLE, node.operator);
            assertEq(vpn.isOperational(nodeId), expected);
        }
        for (uint256 o; o < 3; ++o) {
            address op = handler.operatorAt(o);
            bool expected = vpn.hasRole(Roles.OPERATOR_ROLE, op) && vpn.validatedNodeCount(op) != 0;
            assertEq(vpn.isOperatorActive(op), expected);
        }
    }

    /// @dev The events and their block times alone rebuild every node's full record, every operator's whitelist
    /// status, count and referrer (recorded at most once), and so whether each node is operational and each operator
    /// active: what the payout script needs.
    function invariant_EventsRebuildRegistry() public view {
        for (uint256 k; k < handler.keyCount(); ++k) {
            bytes32 nodeId = keccak256(handler.peerIdOf(k));
            ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
            assertEq(handler.eventOperator(nodeId), node.operator);
            assertEq(uint8(handler.eventStatus(nodeId)), uint8(node.status));
            assertEq(handler.eventOperational(nodeId), vpn.isOperational(nodeId));
            assertEq(handler.eventNodeKey(nodeId), node.nodeKey);
            assertEq(handler.eventRegisteredAt(nodeId), node.registeredAt);
            assertEq(handler.eventValidatedAt(nodeId), node.validatedAt);
            assertEq(handler.eventValidator(nodeId), node.validator);
            assertEq(handler.eventDeactivatedAt(nodeId), node.deactivatedAt);
        }
        for (uint256 o; o < 3; ++o) {
            address op = handler.operatorAt(o);
            assertEq(handler.eventWhitelisted(op), vpn.hasRole(Roles.OPERATOR_ROLE, op));
            assertEq(handler.eventValidatedCount(op), vpn.validatedNodeCount(op));
            assertEq(handler.eventReferrer(op), vpn.operatorReferrerOf(op));
            assertEq(handler.eventReferrerCount(op), vpn.operatorReferrerOf(op) == address(0) ? 0 : 1);
            assertEq(handler.eventActive(op), vpn.isOperatorActive(op));
        }
    }

    /// @dev The time each operator was active, built from the events' intervals, equals the contract's own
    /// isOperatorActive sampled over every time step: the quantity payouts are pro-rated by.
    function invariant_EventsRebuildActiveTime() public view {
        for (uint256 o; o < 3; ++o) {
            address op = handler.operatorAt(o);
            assertEq(handler.eventActiveSeconds(op), handler.sampledActiveSeconds(op));
        }
    }

    /// @dev The runs reached the registry: at least one registration or refusal happened.
    function afterInvariant() public view {
        assertGt(handler.registrations() + handler.refusals(), 0);
    }
}
