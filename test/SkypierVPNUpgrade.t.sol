// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC1967} from "@openzeppelin/contracts/interfaces/IERC1967.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

import {SkypierVPN} from "../src/SkypierVPN.sol";
import {ISkypierVPN} from "../src/interfaces/ISkypierVPN.sol";
import {Roles} from "../src/lib/Roles.sol";
import {SkypierVPNStorage} from "../src/lib/storage/SkypierVPNStorage.sol";
import {NotUUPS} from "./mocks/ClientTokenV2Mock.sol";
import {SkypierVPNV2Mock} from "./mocks/SkypierVPNV2Mock.sol";
import {SkypierVPNTestBase} from "./utils/SkypierVPNTestBase.sol";

/// @notice Deploys through a proxy, upgrades to a test version, and checks that stored data survives. Also pins
/// where the node record, the validated count and the operator record sit in storage, so a later version that
/// moves a field fails here.
contract SkypierVPNUpgradeTest is SkypierVPNTestBase {
    /// @dev A fixed operator address, so its storage slots can be computed off-chain.
    address internal constant OP = address(0xA11CE);

    /// @dev The libp2p spec's secp256k1 key (see Interfaces.t.sol), so the node id is fixed.
    uint256 internal constant SPEC_PRIVATE_KEY = 0x53DADF1D5A164D6B4ACDB15E24AA4C5B1D3461BDBD42ABEDB0A4404D56CED8FB;
    bytes internal constant SPEC_PEER_ID =
        hex"002508021221037777e994e452c21604f91de093ce415f5432f701dd8cd1a7a6fea0e630bfca99";
    bytes32 internal constant SPEC_KEY_Y = 0x1b41b30efa52b659e9db235c31f9975578a17e2b356a6b84837b5b45c555cfb1;
    address internal constant SPEC_NODE_KEY = 0x8b805bF52e9cE863375c5105E1158d519537F5B3;

    // Computed by script (cast keccak / cast index):
    /// @dev keccak256(SPEC_PEER_ID).
    bytes32 internal constant SPEC_NODE_ID = 0x7bc819423eef2e6642a5b5242f1595913a3badc48f19c084c9db2c0ef7019e29;
    /// @dev keccak256(abi.encode(SPEC_NODE_ID, SLOT)): first slot of nodes[SPEC_NODE_ID].
    bytes32 internal constant NODE_SLOT = 0x2e7d1769214bc7256b361fa060cfe50bc24f4edf82f35054b1702d042b51a282;
    /// @dev keccak256(abi.encode(OP, SLOT + 1)): validatedNodeCount[OP].
    bytes32 internal constant COUNT_SLOT = 0xad10944eef00a0559284f1f81aa4f2e650911e90b6da130204023a5d6bd83bac;
    /// @dev keccak256(abi.encode(OP, SLOT + 2)): operators[OP].
    bytes32 internal constant OPERATOR_SLOT = 0xd2cc185ac75d53e90da697d07b5e2e9dd26776b21e68bdd288f6ec71275853a4;
    /// @dev keccak256(abi.encode(uint256(keccak256("eip1967.proxy.implementation")) - 1)).
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    uint48 internal constant T_REG = uint48(T0 + 11);
    uint48 internal constant T_VAL = uint48(T0 + 22);

    function setUp() public override {
        super.setUp();
        _grantOperator(OP);
    }

    /// @dev OP registers the spec node (referred by bob) and val validates it; alice registers nodeA and
    /// deactivates it.
    function _populate() internal returns (bytes32 deactivated) {
        vm.warp(T_REG);
        bytes memory sig = _signDigest(SPEC_PRIVATE_KEY, vpn.registrationDigest(OP, SPEC_PEER_ID));
        vm.prank(OP);
        vpn.registerNode(SPEC_PEER_ID, bob, SPEC_KEY_Y, sig);
        vm.warp(T_VAL);
        _validate(SPEC_NODE_ID);
        deactivated = _register(alice, nodeA);
        _deactivate(alice, deactivated);
    }

    function test_SlotsMatchFormula() public pure {
        assertEq(keccak256(SPEC_PEER_ID), SPEC_NODE_ID);
        bytes32 base = SkypierVPNStorage.SLOT;
        assertEq(keccak256(abi.encode(SPEC_NODE_ID, base)), NODE_SLOT);
        assertEq(keccak256(abi.encode(OP, uint256(base) + 1)), COUNT_SLOT);
        assertEq(keccak256(abi.encode(OP, uint256(base) + 2)), OPERATOR_SLOT);
        assertEq(ERC1967Utils.IMPLEMENTATION_SLOT, IMPLEMENTATION_SLOT);
    }

    /// @dev The node record packs into three slots: (operator, status, registeredAt), (validatedAt,
    /// deactivatedAt, validator), (nodeKey). The operator record is (referrer, registered).
    function test_RecordsStoredAtNamespacedSlots() public {
        _populate();
        uint256 slot0 =
            uint256(uint160(OP)) | (uint256(uint8(ISkypierVPN.NodeStatus.Validated)) << 160) | (uint256(T_REG) << 168);
        uint256 slot1 = uint256(T_VAL) | (uint256(0) << 48) | (uint256(uint160(val)) << 96);
        assertEq(uint256(vm.load(address(vpn), NODE_SLOT)), slot0);
        assertEq(uint256(vm.load(address(vpn), bytes32(uint256(NODE_SLOT) + 1))), slot1);
        assertEq(uint256(vm.load(address(vpn), bytes32(uint256(NODE_SLOT) + 2))), uint256(uint160(SPEC_NODE_KEY)));
        assertEq(uint256(vm.load(address(vpn), COUNT_SLOT)), 1);
        assertEq(uint256(vm.load(address(vpn), OPERATOR_SLOT)), uint256(uint160(bob)) | (uint256(1) << 160));
    }

    function test_Upgrade_KeepsStoredData() public {
        bytes32 deactivated = _populate();
        ISkypierVPN.Node memory before = vpn.nodeOf(SPEC_NODE_ID);
        ISkypierVPN.Node memory beforeDeactivated = vpn.nodeOf(deactivated);
        bytes32 digestBefore = vpn.registrationDigest(OP, SPEC_PEER_ID);
        SkypierVPNV2Mock v2 = new SkypierVPNV2Mock();

        vm.expectEmit(true, false, false, false, address(vpn));
        emit IERC1967.Upgraded(address(v2));
        vm.prank(safe);
        vpn.upgradeToAndCall(address(v2), abi.encodeCall(SkypierVPNV2Mock.initializeV2, (42)));

        SkypierVPNV2Mock upgraded = SkypierVPNV2Mock(address(vpn));
        assertEq(vm.load(address(vpn), IMPLEMENTATION_SLOT), bytes32(uint256(uint160(address(v2)))));
        assertEq(upgraded.version(), 2);
        assertEq(upgraded.marker(), 42);

        // Records, counts, referrer, roles and the EIP-712 domain are unchanged.
        assertEq(keccak256(abi.encode(upgraded.nodeOf(SPEC_NODE_ID))), keccak256(abi.encode(before)));
        assertEq(keccak256(abi.encode(upgraded.nodeOf(deactivated))), keccak256(abi.encode(beforeDeactivated)));
        assertEq(upgraded.validatedNodeCount(OP), 1);
        assertTrue(upgraded.isOperational(SPEC_NODE_ID));
        assertTrue(upgraded.isOperatorActive(OP));
        assertEq(upgraded.operatorReferrerOf(OP), bob);
        assertEq(upgraded.registrationDigest(OP, SPEC_PEER_ID), digestBefore);
        assertTrue(upgraded.hasRole(Roles.DEFAULT_ADMIN_ROLE, safe));
        assertTrue(upgraded.hasRole(Roles.UPGRADER_ROLE, safe));
        assertTrue(upgraded.hasRole(Roles.OPERATOR_ROLE, OP));
        assertTrue(upgraded.hasRole(Roles.VALIDATOR_ROLE, val));

        // The upgraded contract still works: the deactivated node can be registered again.
        _register(alice, nodeA);
        assertEq(uint8(upgraded.nodeOf(deactivated).status), uint8(ISkypierVPN.NodeStatus.Pending));
    }

    function test_Upgrade_ReinitializerRunsOnce() public {
        SkypierVPNV2Mock v2 = new SkypierVPNV2Mock();
        vm.prank(safe);
        vpn.upgradeToAndCall(address(v2), abi.encodeCall(SkypierVPNV2Mock.initializeV2, (1)));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        SkypierVPNV2Mock(address(vpn)).initializeV2(2);
    }

    function test_Upgrade_RevertsForStranger() public {
        SkypierVPNV2Mock v2 = new SkypierVPNV2Mock();
        vm.prank(stranger);
        vm.expectRevert(_unauthorized(stranger, Roles.UPGRADER_ROLE));
        vpn.upgradeToAndCall(address(v2), "");
    }

    /// @dev Upgrading needs UPGRADER_ROLE itself; DEFAULT_ADMIN_ROLE alone is not enough.
    function test_Upgrade_RevertsForAdminWithoutUpgraderRole() public {
        address adminOnly = makeAddr("adminOnly");
        vm.prank(safe);
        vpn.grantRole(Roles.DEFAULT_ADMIN_ROLE, adminOnly);
        SkypierVPNV2Mock v2 = new SkypierVPNV2Mock();
        vm.prank(adminOnly);
        vm.expectRevert(_unauthorized(adminOnly, Roles.UPGRADER_ROLE));
        vpn.upgradeToAndCall(address(v2), "");
    }

    function test_Upgrade_RevertsForOperatorAndValidator() public {
        SkypierVPNV2Mock v2 = new SkypierVPNV2Mock();
        address[2] memory callers = [alice, val];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(_unauthorized(callers[i], Roles.UPGRADER_ROLE));
            vpn.upgradeToAndCall(address(v2), "");
        }
    }

    function test_Upgrade_RevertsForNonUUPSImplementation() public {
        NotUUPS bad = new NotUUPS();
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(ERC1967Utils.ERC1967InvalidImplementation.selector, address(bad)));
        vpn.upgradeToAndCall(address(bad), "");
    }

    function test_Upgrade_CannotBeCalledOnImplementation() public {
        SkypierVPN impl = SkypierVPN(_newVpnImpl());
        SkypierVPNV2Mock v2 = new SkypierVPNV2Mock();
        vm.expectRevert(UUPSUpgradeable.UUPSUnauthorizedCallContext.selector);
        impl.upgradeToAndCall(address(v2), "");
    }
}
