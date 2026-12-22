// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC5267} from "@openzeppelin/contracts/interfaces/IERC5267.sol";

import {SkypierVPN} from "../src/SkypierVPN.sol";
import {ISkypierVPN} from "../src/interfaces/ISkypierVPN.sol";
import {Roles} from "../src/lib/Roles.sol";
import {SkypierVPNTestBase} from "./utils/SkypierVPNTestBase.sol";

/// @notice Unit tests for SkypierVPN: initialize, registration (whitelist, ownership, lifecycle, referrer),
/// validation, deactivation, the views and ERC-165. Key and signature checks are in SkypierVPNSignature.t.sol.
contract SkypierVPNTest is SkypierVPNTestBase {
    // ---------------------------------------------------------------- initialize

    function test_Initialize_GrantsAdminAndUpgraderToSafeOnly() public view {
        assertTrue(vpn.hasRole(Roles.DEFAULT_ADMIN_ROLE, safe));
        assertTrue(vpn.hasRole(Roles.UPGRADER_ROLE, safe));
        assertFalse(vpn.hasRole(Roles.PAUSER_ROLE, safe));
        assertFalse(vpn.hasRole(Roles.OPERATOR_ROLE, safe));
        assertFalse(vpn.hasRole(Roles.VALIDATOR_ROLE, safe));
        assertFalse(vpn.hasRole(Roles.DEFAULT_ADMIN_ROLE, address(this)));
        assertFalse(vpn.hasRole(Roles.UPGRADER_ROLE, address(this)));
        assertEq(vpn.getRoleAdmin(Roles.OPERATOR_ROLE), Roles.DEFAULT_ADMIN_ROLE);
        assertEq(vpn.getRoleAdmin(Roles.VALIDATOR_ROLE), Roles.DEFAULT_ADMIN_ROLE);
    }

    /// @dev Reads the logs of the proxy deployment, since the proxy's address isn't known before it exists.
    function test_Initialize_EmitsRoleGrants() public {
        address impl = _newVpnImpl();
        vm.recordLogs();
        ERC1967Proxy proxy = new ERC1967Proxy(impl, abi.encodeCall(SkypierVPN.initialize, (safe)));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 grants;
        bool adminGranted;
        bool upgraderGranted;
        for (uint256 i = 0; i < logs.length; i++) {
            Vm.Log memory log = logs[i];
            if (log.emitter != address(proxy) || log.topics[0] != IAccessControl.RoleGranted.selector) continue;
            grants++;
            assertEq(log.topics[2], bytes32(uint256(uint160(safe))));
            if (log.topics[1] == Roles.DEFAULT_ADMIN_ROLE) adminGranted = true;
            if (log.topics[1] == Roles.UPGRADER_ROLE) upgraderGranted = true;
        }
        assertEq(grants, 2);
        assertTrue(adminGranted);
        assertTrue(upgraderGranted);
    }

    function test_Initialize_SetsEip712Domain() public view {
        (bytes1 fields, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            vpn.eip712Domain();
        assertEq(fields, hex"0f"); // name, version, chainId, verifyingContract
        assertEq(name, "SkypierVPN");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifyingContract, address(vpn));
    }

    function test_Initialize_RevertsOnZeroAdmin() public {
        address impl = _newVpnImpl();
        vm.expectRevert(ISkypierVPN.ZeroAddress.selector);
        new ERC1967Proxy(impl, abi.encodeCall(SkypierVPN.initialize, (address(0))));
    }

    function test_Initialize_CannotRunTwice() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        vpn.initialize(stranger);
    }

    function test_Implementation_CannotBeInitialized() public {
        SkypierVPN impl = SkypierVPN(_newVpnImpl());
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(stranger);
    }

    // ---------------------------------------------------------------- whitelist (OPERATOR_ROLE)

    function test_Whitelist_SafeGrantsAndRevokes() public {
        vm.prank(safe);
        vpn.grantRole(Roles.OPERATOR_ROLE, stranger);
        assertTrue(vpn.hasRole(Roles.OPERATOR_ROLE, stranger));
        _register(stranger, nodeA);
        _revokeOperator(stranger);
        assertFalse(vpn.hasRole(Roles.OPERATOR_ROLE, stranger));
    }

    function test_Whitelist_OnlyAdminGrantsOperator() public {
        address[3] memory callers = [alice, val, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(_unauthorized(callers[i], Roles.DEFAULT_ADMIN_ROLE));
            vpn.grantRole(Roles.OPERATOR_ROLE, stranger);
        }
    }

    function test_Whitelist_OnlyAdminGrantsValidator() public {
        address[3] memory callers = [alice, val, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(_unauthorized(callers[i], Roles.DEFAULT_ADMIN_ROLE));
            vpn.grantRole(Roles.VALIDATOR_ROLE, stranger);
        }
    }

    function test_Whitelist_OnlyAdminRevokesOperator() public {
        vm.prank(bob);
        vm.expectRevert(_unauthorized(bob, Roles.DEFAULT_ADMIN_ROLE));
        vpn.revokeRole(Roles.OPERATOR_ROLE, alice);
    }

    // ---------------------------------------------------------------- registerNode

    function test_RegisterNode_NewNodeIsPending() public {
        vm.warp(T0 + 100);
        bytes32 nodeId = _register(alice, nodeA);

        assertEq(nodeId, keccak256(_peerId(nodeA)));
        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        assertEq(node.operator, alice);
        assertEq(uint8(node.status), uint8(ISkypierVPN.NodeStatus.Pending));
        assertEq(node.registeredAt, T0 + 100);
        assertEq(node.validatedAt, 0);
        assertEq(node.deactivatedAt, 0);
        assertEq(node.validator, address(0));
        assertEq(node.nodeKey, nodeA.addr);
        assertFalse(vpn.isOperational(nodeId));
        assertEq(vpn.validatedNodeCount(alice), 0);
        assertFalse(vpn.isOperatorActive(alice));
    }

    function test_RegisterNode_EmitsNodeRegisteredWithPeerIdAndKey() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        bytes32 nodeId = keccak256(peerId);

        vm.expectEmit(true, true, false, true, address(vpn));
        emit ISkypierVPN.NodeRegistered(nodeId, alice, peerId, nodeA.addr);
        vm.prank(alice);
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    function test_RegisterNode_RevertsForNonOperator() public {
        address[3] memory callers = [val, safe, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            bytes memory peerId = _peerId(nodeA);
            bytes memory sig = _sign(nodeA, callers[i]);
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, callers[i]));
            vpn.registerNode(peerId, address(0), _y(nodeA), sig);
        }
    }

    function test_RegisterNode_RevertsAfterOperatorRevoked() public {
        _revokeOperator(alice);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, alice));
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    function test_RegisterNode_OperatorCanRegisterSeveralNodes() public {
        bytes32 a = _register(alice, nodeA);
        bytes32 b = _register(alice, nodeB);
        assertTrue(a != b);
        assertEq(vpn.nodeOf(b).operator, alice);
    }

    /// @dev Spec scenario: a second operator can't take a PeerID another operator registered.
    function test_RegisterNode_RevertsWhenPeerIdTakenByAnotherOperator() public {
        bytes32 nodeId = _register(alice, nodeA);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, bob); // the node key really did sign for bob
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.PeerIdTaken.selector, nodeId, alice));
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    /// @dev Spec scenario: even after it is deactivated, the PeerID stays with its operator.
    function test_RegisterNode_RevertsWhenDeactivatedPeerIdTakenByAnotherOperator() public {
        bytes32 nodeId = _live(alice, nodeA);
        _deactivate(alice, nodeId);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, bob);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.PeerIdTaken.selector, nodeId, alice));
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    /// @dev The operator stays the owner after losing the role: another operator still can't take the PeerID.
    function test_RegisterNode_RevertsWhenPeerIdOfRevokedOperatorTaken() public {
        bytes32 nodeId = _register(alice, nodeA);
        _deactivate(alice, nodeId);
        _revokeOperator(alice);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, bob);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.PeerIdTaken.selector, nodeId, alice));
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    function test_RegisterNode_RevertsWhenPending() public {
        bytes32 nodeId = _register(alice, nodeA);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, ISkypierVPN.NodeStatus.Pending)
        );
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    function test_RegisterNode_RevertsWhenValidated() public {
        bytes32 nodeId = _live(alice, nodeA);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, ISkypierVPN.NodeStatus.Validated)
        );
        vpn.registerNode(peerId, address(0), _y(nodeA), sig);
    }

    /// @dev The same operator re-registers a deactivated node: back to Pending, needs validating again; operator,
    /// node key and deactivatedAt stay, validatedAt and validator are cleared.
    function test_RegisterNode_SameOperatorReRegistersDeactivatedNode() public {
        bytes32 nodeId = _live(alice, nodeA);
        vm.warp(T0 + 10);
        _deactivate(alice, nodeId);
        vm.warp(T0 + 20);

        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        vm.expectEmit(true, true, false, true, address(vpn));
        emit ISkypierVPN.NodeRegistered(nodeId, alice, peerId, nodeA.addr);
        vm.prank(alice);
        assertEq(vpn.registerNode(peerId, address(0), _y(nodeA), sig), nodeId);

        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        assertEq(uint8(node.status), uint8(ISkypierVPN.NodeStatus.Pending));
        assertEq(node.operator, alice);
        assertEq(node.nodeKey, nodeA.addr);
        assertEq(node.registeredAt, T0 + 20);
        assertEq(node.validatedAt, 0);
        assertEq(node.validator, address(0));
        assertEq(node.deactivatedAt, T0 + 10);
        assertFalse(vpn.isOperational(nodeId));

        vm.warp(T0 + 30);
        _validate(nodeId);
        assertTrue(vpn.isOperational(nodeId));
        assertEq(vpn.nodeOf(nodeId).validatedAt, T0 + 30);
    }

    /// @dev A node the Safe deactivated can also be registered again by its operator (the spec doesn't
    /// distinguish who deactivated); it then needs validating again.
    function test_RegisterNode_ReRegistersNodeTheSafeDeactivated() public {
        bytes32 nodeId = _live(alice, nodeA);
        _deactivate(safe, nodeId);
        _register(alice, nodeA);
        assertEq(uint8(_status(nodeId)), uint8(ISkypierVPN.NodeStatus.Pending));
        assertFalse(vpn.isOperational(nodeId));
    }

    function test_RegisterNode_RecordsReferrerOnFirstRegistration() public {
        vm.expectEmit(true, true, false, false, address(vpn));
        emit ISkypierVPN.OperatorReferrerRecorded(alice, bob);
        _register(alice, nodeA, bob);
        assertEq(vpn.operatorReferrerOf(alice), bob);
    }

    /// @dev The referrer is not checked against the whitelist: anyone may refer an operator.
    function test_RegisterNode_ReferrerNeedNotBeOperator() public {
        _register(alice, nodeA, stranger);
        assertEq(vpn.operatorReferrerOf(alice), stranger);
    }

    function test_RegisterNode_LaterReferrerIgnored() public {
        _register(alice, nodeA, bob);
        vm.recordLogs();
        _register(alice, nodeB, stranger);
        assertEq(vpn.operatorReferrerOf(alice), bob);
        _assertNoReferrerEvent(vm.getRecordedLogs());
    }

    /// @dev A first registration without a referrer closes the record: a referrer named later is ignored.
    function test_RegisterNode_NoReferrerOnFirstRegistrationIsFinal() public {
        vm.recordLogs();
        _register(alice, nodeA);
        _assertNoReferrerEvent(vm.getRecordedLogs());
        _register(alice, nodeB, bob);
        assertEq(vpn.operatorReferrerOf(alice), address(0));
    }

    /// @dev Naming the recorded referrer again emits no second event, for a new node, a re-registered one, or after
    /// the role was revoked and granted again.
    function test_RegisterNode_SameReferrerAgainEmitsNothing() public {
        bytes32 nodeId = _register(alice, nodeA, bob);
        vm.recordLogs();
        _register(alice, nodeB, bob);
        _deactivate(alice, nodeId);
        _revokeOperator(alice);
        _grantOperator(alice);
        _register(alice, nodeA, bob);
        _assertNoReferrerEvent(vm.getRecordedLogs());
        assertEq(vpn.operatorReferrerOf(alice), bob);
    }

    /// @dev Re-registering a deactivated node is not a first registration either.
    function test_RegisterNode_ReRegistrationDoesNotRecordReferrer() public {
        bytes32 nodeId = _register(alice, nodeA);
        _deactivate(alice, nodeId);
        _register(alice, nodeA, bob);
        assertEq(vpn.operatorReferrerOf(alice), address(0));
    }

    function test_RegisterNode_RevertsOnSelfReferral() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        vm.prank(alice);
        vm.expectRevert(ISkypierVPN.SelfReferral.selector);
        vpn.registerNode(peerId, alice, _y(nodeA), sig);
        assertEq(uint8(_status(keccak256(peerId))), uint8(ISkypierVPN.NodeStatus.None));
    }

    /// @dev After the first registration, naming oneself is ignored like any later referrer.
    function test_RegisterNode_LaterSelfReferralIgnored() public {
        _register(alice, nodeA);
        _register(alice, nodeB, alice);
        assertEq(vpn.operatorReferrerOf(alice), address(0));
    }

    function _assertNoReferrerEvent(Vm.Log[] memory logs) internal pure {
        for (uint256 i = 0; i < logs.length; i++) {
            assertTrue(logs[i].topics[0] != ISkypierVPN.OperatorReferrerRecorded.selector);
        }
    }

    // ---------------------------------------------------------------- validateNode

    function test_ValidateNode_MakesNodeValidatedAndOperational() public {
        bytes32 nodeId = _register(alice, nodeA);
        vm.warp(T0 + 50);
        vm.expectEmit(true, true, true, true, address(vpn));
        emit ISkypierVPN.NodeValidated(nodeId, alice, val);
        _validate(nodeId);

        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        assertEq(uint8(node.status), uint8(ISkypierVPN.NodeStatus.Validated));
        assertEq(node.validatedAt, T0 + 50);
        assertEq(node.validator, val);
        assertTrue(vpn.isOperational(nodeId));
        assertEq(vpn.validatedNodeCount(alice), 1);
        assertTrue(vpn.isOperatorActive(alice));
    }

    function test_ValidateNode_RevertsForNonValidator() public {
        bytes32 nodeId = _register(alice, nodeA);
        address[4] memory callers = [safe, alice, bob, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(_unauthorized(callers[i], Roles.VALIDATOR_ROLE));
            vpn.validateNode(nodeId);
        }
    }

    function test_ValidateNode_RevertsForUnknownNode() public {
        bytes32 nodeId = keccak256("nothing");
        vm.prank(val);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.UnknownNode.selector, nodeId));
        vpn.validateNode(nodeId);
    }

    function test_ValidateNode_RevertsWhenAlreadyValidated() public {
        bytes32 nodeId = _live(alice, nodeA);
        vm.prank(val);
        vm.expectRevert(
            abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, ISkypierVPN.NodeStatus.Validated)
        );
        vpn.validateNode(nodeId);
    }

    function test_ValidateNode_RevertsWhenDeactivated() public {
        bytes32 nodeId = _register(alice, nodeA);
        _deactivate(alice, nodeId);
        vm.prank(val);
        vm.expectRevert(
            abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, ISkypierVPN.NodeStatus.Deactivated)
        );
        vpn.validateNode(nodeId);
    }

    /// @dev Spec scenario: a wallet holding both OPERATOR_ROLE and VALIDATOR_ROLE can't validate its own node.
    function test_ValidateNode_RevertsOnSelfValidation() public {
        vm.prank(safe);
        vpn.grantRole(Roles.VALIDATOR_ROLE, alice);
        bytes32 nodeId = _register(alice, nodeA);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.SelfValidation.selector, nodeId));
        vpn.validateNode(nodeId);
    }

    /// @dev The check reads roles when validating: gaining VALIDATOR_ROLE after registering doesn't help.
    function test_ValidateNode_RevertsWhenOperatorBecomesValidatorLater() public {
        bytes32 nodeId = _register(alice, nodeA);
        vm.prank(safe);
        vpn.grantRole(Roles.VALIDATOR_ROLE, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.SelfValidation.selector, nodeId));
        vpn.validateNode(nodeId);
    }

    /// @dev Renouncing the role while a node is Pending stops its validation, as a revocation does.
    function test_ValidateNode_RevertsAfterOperatorRenounced() public {
        bytes32 nodeId = _register(alice, nodeA);
        vm.prank(alice);
        vpn.renounceRole(Roles.OPERATOR_ROLE, alice);
        vm.prank(val);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, alice));
        vpn.validateNode(nodeId);
    }

    /// @dev The same wallet can still validate another operator's node.
    function test_ValidateNode_OperatorValidatorValidatesOthersNode() public {
        vm.prank(safe);
        vpn.grantRole(Roles.VALIDATOR_ROLE, alice);
        bytes32 nodeId = _register(bob, nodeB);
        vm.prank(alice);
        vpn.validateNode(nodeId);
        assertEq(vpn.nodeOf(nodeId).validator, alice);
    }

    /// @dev Decision 2026-12-21: no validation while the node's operator lacks OPERATOR_ROLE.
    function test_ValidateNode_RevertsWhileOperatorRevoked() public {
        bytes32 nodeId = _register(alice, nodeA);
        _revokeOperator(alice);
        vm.prank(val);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, alice));
        vpn.validateNode(nodeId);
        assertEq(uint8(_status(nodeId)), uint8(ISkypierVPN.NodeStatus.Pending));
        assertEq(vpn.validatedNodeCount(alice), 0);

        // Reinstated: the Pending node can now be validated.
        _grantOperator(alice);
        _validate(nodeId);
        assertTrue(vpn.isOperational(nodeId));
    }

    /// @dev SelfValidation is checked before the operator's role: the order the interface documents.
    function test_ValidateNode_SelfValidationCheckedBeforeWhitelist() public {
        vm.prank(safe);
        vpn.grantRole(Roles.VALIDATOR_ROLE, alice);
        bytes32 nodeId = _register(alice, nodeA);
        _revokeOperator(alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.SelfValidation.selector, nodeId));
        vpn.validateNode(nodeId);
    }

    // ---------------------------------------------------------------- deactivateNode

    function test_DeactivateNode_ByOperatorFromValidated() public {
        bytes32 nodeId = _live(alice, nodeA);
        vm.warp(T0 + 70);
        vm.expectEmit(true, true, true, true, address(vpn));
        emit ISkypierVPN.NodeDeactivated(nodeId, alice, alice);
        _deactivate(alice, nodeId);

        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        assertEq(uint8(node.status), uint8(ISkypierVPN.NodeStatus.Deactivated));
        assertEq(node.deactivatedAt, T0 + 70);
        assertEq(node.validator, val); // history kept until re-registration
        assertFalse(vpn.isOperational(nodeId));
        assertEq(vpn.validatedNodeCount(alice), 0);
        assertFalse(vpn.isOperatorActive(alice));
    }

    function test_DeactivateNode_BySafe() public {
        bytes32 nodeId = _live(alice, nodeA);
        vm.expectEmit(true, true, true, true, address(vpn));
        emit ISkypierVPN.NodeDeactivated(nodeId, alice, safe);
        _deactivate(safe, nodeId);
        assertFalse(vpn.isOperational(nodeId));
        assertEq(vpn.validatedNodeCount(alice), 0);
    }

    function test_DeactivateNode_PendingNodeKeepsCount() public {
        _live(alice, nodeA);
        bytes32 pending = _register(alice, nodeB);
        _deactivate(alice, pending);
        assertEq(uint8(_status(pending)), uint8(ISkypierVPN.NodeStatus.Deactivated));
        assertEq(vpn.validatedNodeCount(alice), 1);
        assertTrue(vpn.isOperatorActive(alice));
    }

    /// @dev Timestamps over two cycles: a Validated node keeps validatedAt and validator once deactivated;
    /// re-registering clears them for good, so they stay zero if the node is then deactivated while Pending;
    /// deactivatedAt is always the latest deactivation.
    function test_DeactivateNode_TimestampsOverTwoCycles() public {
        bytes32 nodeId = _register(alice, nodeA);
        vm.warp(T0 + 20);
        _validate(nodeId);
        vm.warp(T0 + 30);
        _deactivate(alice, nodeId);
        ISkypierVPN.Node memory node = vpn.nodeOf(nodeId);
        assertEq(node.validatedAt, T0 + 20);
        assertEq(node.validator, val);
        assertEq(node.deactivatedAt, T0 + 30);

        vm.warp(T0 + 40);
        _register(alice, nodeA);
        vm.warp(T0 + 50);
        _deactivate(safe, nodeId);
        node = vpn.nodeOf(nodeId);
        assertEq(node.registeredAt, T0 + 40);
        assertEq(node.validatedAt, 0);
        assertEq(node.validator, address(0));
        assertEq(node.deactivatedAt, T0 + 50);
    }

    /// @dev A node deactivated while Pending, and never validated, still records when.
    function test_DeactivateNode_PendingRecordsTime() public {
        bytes32 nodeId = _register(alice, nodeA);
        vm.warp(T0 + 60);
        _deactivate(alice, nodeId);
        assertEq(vpn.nodeOf(nodeId).deactivatedAt, T0 + 60);
    }

    /// @dev The operator can deactivate its node after losing the role.
    function test_DeactivateNode_ByRevokedOperator() public {
        bytes32 nodeId = _live(alice, nodeA);
        _revokeOperator(alice);
        _deactivate(alice, nodeId);
        assertEq(uint8(_status(nodeId)), uint8(ISkypierVPN.NodeStatus.Deactivated));
        assertEq(vpn.validatedNodeCount(alice), 0);
    }

    function test_DeactivateNode_RevertsForOthers() public {
        bytes32 nodeId = _live(alice, nodeA);
        address[3] memory callers = [bob, val, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotNodeOperator.selector, nodeId, callers[i]));
            vpn.deactivateNode(nodeId);
        }
    }

    /// @dev Only DEFAULT_ADMIN_ROLE stands in for the operator; the upgrader role alone doesn't.
    function test_DeactivateNode_RevertsForUpgraderWithoutAdmin() public {
        bytes32 nodeId = _live(alice, nodeA);
        address upgraderOnly = makeAddr("upgraderOnly");
        vm.prank(safe);
        vpn.grantRole(Roles.UPGRADER_ROLE, upgraderOnly);
        vm.prank(upgraderOnly);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotNodeOperator.selector, nodeId, upgraderOnly));
        vpn.deactivateNode(nodeId);
    }

    function test_DeactivateNode_RevertsForUnknownNode() public {
        bytes32 nodeId = keccak256("nothing");
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.UnknownNode.selector, nodeId));
        vpn.deactivateNode(nodeId);
    }

    function test_DeactivateNode_RevertsWhenAlreadyDeactivated() public {
        bytes32 nodeId = _live(alice, nodeA);
        _deactivate(alice, nodeId);
        vm.prank(safe);
        vm.expectRevert(
            abi.encodeWithSelector(ISkypierVPN.InvalidStatus.selector, nodeId, ISkypierVPN.NodeStatus.Deactivated)
        );
        vpn.deactivateNode(nodeId);
    }

    /// @dev NotNodeOperator is checked before the status: the order the interface documents.
    function test_DeactivateNode_AuthCheckedBeforeStatus() public {
        bytes32 nodeId = _live(alice, nodeA);
        _deactivate(alice, nodeId);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotNodeOperator.selector, nodeId, stranger));
        vpn.deactivateNode(nodeId);
    }

    // ---------------------------------------------------------------- operational and active

    /// @dev Spec scenario: revoking OPERATOR_ROLE stops all of that operator's nodes in the same transaction.
    function test_RevokeOperator_StopsAllItsNodesAtOnce() public {
        bytes32 a = _live(alice, nodeA);
        bytes32 b = _live(alice, nodeB);
        bytes32 c = _live(bob, nodeC);

        _revokeOperator(alice);
        assertFalse(vpn.isOperational(a));
        assertFalse(vpn.isOperational(b));
        assertTrue(vpn.isOperational(c));
        assertFalse(vpn.isOperatorActive(alice));
        assertTrue(vpn.isOperatorActive(bob));
        // Statuses and the count don't change; only the role does.
        assertEq(uint8(_status(a)), uint8(ISkypierVPN.NodeStatus.Validated));
        assertEq(vpn.validatedNodeCount(alice), 2);
    }

    /// @dev Granting the role again revives the operator's Validated nodes.
    function test_RegrantOperator_RevivesValidatedNodes() public {
        bytes32 a = _live(alice, nodeA);
        _revokeOperator(alice);
        _grantOperator(alice);
        assertTrue(vpn.isOperational(a));
        assertTrue(vpn.isOperatorActive(alice));
    }

    /// @dev An operator that renounces its own role stops its nodes the same way.
    function test_RenounceOperator_StopsItsNodes() public {
        bytes32 a = _live(alice, nodeA);
        vm.prank(alice);
        vpn.renounceRole(Roles.OPERATOR_ROLE, alice);
        assertFalse(vpn.isOperational(a));
        assertFalse(vpn.isOperatorActive(alice));
    }

    /// @dev The Safe is an ordinary operator if it holds the role: revoking it stops the Safe's nodes too.
    function test_IsOperational_SafeAsOperator() public {
        _grantOperator(safe);
        bytes32 nodeId = _live(safe, nodeA);
        assertTrue(vpn.isOperational(nodeId));
        assertTrue(vpn.isOperatorActive(safe));
        _revokeOperator(safe);
        assertFalse(vpn.isOperational(nodeId));
        assertFalse(vpn.isOperatorActive(safe));
        _deactivate(safe, nodeId);
        assertEq(vpn.validatedNodeCount(safe), 0);
    }

    function test_IsOperational_FalseForUnknownPendingAndDeactivated() public {
        assertFalse(vpn.isOperational(keccak256("nothing")));
        bytes32 nodeId = _register(alice, nodeA);
        assertFalse(vpn.isOperational(nodeId));
        _validate(nodeId);
        assertTrue(vpn.isOperational(nodeId));
        _deactivate(alice, nodeId);
        assertFalse(vpn.isOperational(nodeId));
    }

    /// @dev Active while the operator holds the role and has at least one Validated node.
    function test_IsOperatorActive_FollowsValidatedNodes() public {
        assertFalse(vpn.isOperatorActive(alice));
        bytes32 a = _live(alice, nodeA);
        bytes32 b = _live(alice, nodeB);
        assertEq(vpn.validatedNodeCount(alice), 2);
        _deactivate(alice, a);
        assertTrue(vpn.isOperatorActive(alice));
        _deactivate(safe, b);
        assertFalse(vpn.isOperatorActive(alice));
        assertEq(vpn.validatedNodeCount(alice), 0);
    }

    function test_IsOperatorActive_FalseForNonOperatorWithoutNodes() public view {
        assertFalse(vpn.isOperatorActive(stranger));
        assertEq(vpn.validatedNodeCount(stranger), 0);
        assertEq(vpn.operatorReferrerOf(stranger), address(0));
    }

    function test_NodeOf_UnknownIsZero() public view {
        ISkypierVPN.Node memory node = vpn.nodeOf(keccak256("nothing"));
        assertEq(node.operator, address(0));
        assertEq(uint8(node.status), 0);
        assertEq(node.registeredAt, 0);
        assertEq(node.validatedAt, 0);
        assertEq(node.deactivatedAt, 0);
        assertEq(node.validator, address(0));
        assertEq(node.nodeKey, address(0));
    }

    /// @dev nodeIdOf is keccak256 of the binary PeerID, for any input.
    function test_NodeIdOf_IsKeccakOfBinaryPeerId() public view {
        bytes memory peerId = _peerId(nodeA);
        assertEq(vpn.nodeIdOf(peerId), keccak256(peerId));
        assertEq(vpn.nodeIdOf(""), keccak256(""));
    }

    /// @dev The PeerID round-trips through the event: NodeRegistered carries the exact bytes, whose hash is the
    /// node id (decision 2026-12-21: no PeerID in storage).
    function test_PeerId_RoundTripsThroughEvent() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        vm.recordLogs();
        vm.prank(alice);
        bytes32 nodeId = vpn.registerNode(peerId, address(0), _y(nodeA), sig);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], ISkypierVPN.NodeRegistered.selector);
        assertEq(logs[0].topics[1], nodeId);
        (bytes memory emitted, address nodeKey) = abi.decode(logs[0].data, (bytes, address));
        assertEq(emitted, peerId);
        assertEq(keccak256(emitted), nodeId);
        assertEq(nodeKey, nodeA.addr);
    }

    // ---------------------------------------------------------------- ERC-165

    function test_SupportsInterface() public view {
        assertTrue(vpn.supportsInterface(type(IERC165).interfaceId));
        assertTrue(vpn.supportsInterface(type(IAccessControl).interfaceId));
        assertTrue(vpn.supportsInterface(type(ISkypierVPN).interfaceId));
        assertFalse(vpn.supportsInterface(0xffffffff));
        // A real interface the contract has functions for but doesn't report through ERC-165.
        assertFalse(vpn.supportsInterface(type(IERC5267).interfaceId));
    }

    /// @dev XOR of the ten ISkypierVPN selectors, computed by script. Changes if the interface changes.
    function test_SkypierVPNInterfaceIdPinned() public pure {
        assertEq(type(ISkypierVPN).interfaceId, bytes4(0xe3351331));
    }
}
