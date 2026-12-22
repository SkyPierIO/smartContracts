// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Test.sol";

import {SkypierVPN} from "../src/SkypierVPN.sol";
import {
    ISkypierVPN,
    REGISTER_NODE_TYPEHASH,
    SECP256K1_PEER_ID_LENGTH,
    SECP256K1_PEER_ID_PREFIX
} from "../src/interfaces/ISkypierVPN.sol";
import {Roles} from "../src/lib/Roles.sol";
import {SkypierVPNTestBase} from "./utils/SkypierVPNTestBase.sol";

/// @notice The node key's consent in registerNode: PeerID form, the y coordinate, and the EIP-712 signature.
contract SkypierVPNSignatureTest is SkypierVPNTestBase {
    // The secp256k1 test key published in the libp2p PeerID spec (peer-ids.md, "Test vectors"), also pinned in
    // Interfaces.t.sol. Its PeerID in text form is 16Uiu2HAmLhLvBoYaoZfaMUKuibM6ac163GwKY74c5kiSLg5KvLpY.
    uint256 internal constant SPEC_PRIVATE_KEY = 0x53DADF1D5A164D6B4ACDB15E24AA4C5B1D3461BDBD42ABEDB0A4404D56CED8FB;
    bytes internal constant SPEC_PEER_ID =
        hex"002508021221037777e994e452c21604f91de093ce415f5432f701dd8cd1a7a6fea0e630bfca99";
    bytes32 internal constant SPEC_KEY_Y = 0x1b41b30efa52b659e9db235c31f9975578a17e2b356a6b84837b5b45c555cfb1;
    address internal constant SPEC_NODE_KEY = 0x8b805bF52e9cE863375c5105E1158d519537F5B3;

    /// @dev keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)").
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    // ---------------------------------------------------------------- the spec's test vector

    /// @dev The libp2p spec key registers, and its stored node key is the address computed off-chain.
    function test_SpecVector_Registers() public {
        bytes memory sig = _signDigest(SPEC_PRIVATE_KEY, vpn.registrationDigest(alice, SPEC_PEER_ID));
        vm.prank(alice);
        bytes32 nodeId = vpn.registerNode(SPEC_PEER_ID, address(0), SPEC_KEY_Y, sig);
        assertEq(nodeId, keccak256(SPEC_PEER_ID));
        assertEq(vpn.nodeOf(nodeId).nodeKey, SPEC_NODE_KEY);
        assertEq(vm.addr(SPEC_PRIVATE_KEY), SPEC_NODE_KEY);
    }

    /// @dev The forge wallet helper builds PeerIDs in the same form as the spec vector.
    function test_SpecVector_PeerIdBuiltLikeHelpers() public {
        Vm.Wallet memory w = vm.createWallet(SPEC_PRIVATE_KEY);
        assertEq(_peerId(w), SPEC_PEER_ID);
        assertEq(_y(w), SPEC_KEY_Y);
    }

    /// @dev The worked example given to the Go node's maintainer in the Core MVP brief: Base Sepolia's chain id and a
    /// placeholder proxy address. decred's SignCompact, which the Go node already has, produces the same signature
    /// once its first byte (27 or 28) is moved to the end. If this test fails, that example is wrong too.
    function test_PublishedGoNodeExample_Registers() public {
        vm.chainId(84532);
        address at = 0x1111111111111111111111111111111111111111;
        bytes memory init = abi.encodeCall(SkypierVPN.initialize, (safe));
        deployCodeTo("ERC1967Proxy.sol:ERC1967Proxy", abi.encode(_newVpnImpl(), init), at);
        vpn = SkypierVPN(at);
        address operator = address(0xA11CE);
        _grantOperator(operator);

        bytes32 digest = 0x495da06da462c8daf6ce5a57f7477114423664b6b2b9016d8a2e6be3a6f16883;
        assertEq(vpn.registrationDigest(operator, SPEC_PEER_ID), digest);
        bytes memory sig = abi.encodePacked(
            bytes32(0x3bdf1567d2808ec3c83dbb30b580dbc9cc61948df0e30eacac9a178d57f2755c),
            bytes32(0x4437aaefaccca2e3a7d53a62514cea08a41f73696da0ca51837051e8718b4efc),
            uint8(0x1b)
        );
        vm.prank(operator);
        bytes32 nodeId = vpn.registerNode(SPEC_PEER_ID, address(0), SPEC_KEY_Y, sig);
        assertEq(vpn.nodeOf(nodeId).nodeKey, SPEC_NODE_KEY);
    }

    // ---------------------------------------------------------------- the digest

    /// @dev registrationDigest is the EIP-712 digest of RegisterNode(operator, peerId), rebuilt here from the
    /// standard's definition, with `bytes` hashed.
    function test_RegistrationDigest_MatchesEip712() public view {
        bytes memory peerId = _peerId(nodeA);
        bytes32 domainSeparator = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("SkypierVPN"), keccak256("1"), block.chainid, address(vpn))
        );
        bytes32 structHash = keccak256(abi.encode(REGISTER_NODE_TYPEHASH, alice, keccak256(peerId)));
        bytes32 expected = keccak256(abi.encodePacked(hex"1901", domainSeparator, structHash));
        assertEq(vpn.registrationDigest(alice, peerId), expected);
    }

    function test_RegistrationDigest_DependsOnOperatorPeerIdChainAndContract() public {
        bytes memory peerId = _peerId(nodeA);
        bytes32 d = vpn.registrationDigest(alice, peerId);
        assertTrue(d != vpn.registrationDigest(bob, peerId));
        assertTrue(d != vpn.registrationDigest(alice, _peerId(nodeB)));
        assertTrue(d != _deployVpn(safe).registrationDigest(alice, peerId));
        vm.chainId(block.chainid + 1);
        assertTrue(d != vpn.registrationDigest(alice, peerId));
    }

    // ---------------------------------------------------------------- signature refused

    /// @dev Spec scenario: a node key that didn't sign for this operator is refused.
    function test_RegisterNode_RevertsWhenKeySignedForAnotherOperator() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, bob);
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    /// @dev Another key's signature: the operator holds a key but not the one inside the PeerID.
    function test_RegisterNode_RevertsWhenWrongKeySigned() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _signDigest(nodeB.privateKey, vpn.registrationDigest(alice, peerId));
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    /// @dev The operator's own wallet signature isn't the node's consent.
    function test_RegisterNode_RevertsWhenOperatorSignsInsteadOfNode() public {
        Vm.Wallet memory op = vm.createWallet("operatorWallet");
        vm.prank(safe);
        vpn.grantRole(Roles.OPERATOR_ROLE, op.addr);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _signDigest(op.privateKey, vpn.registrationDigest(op.addr, peerId));
        _expectRegisterRevert(op.addr, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    function test_RegisterNode_RevertsWhenSignatureForAnotherPeerId() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _signDigest(nodeA.privateKey, vpn.registrationDigest(alice, _peerId(nodeB)));
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    /// @dev A signature made for another deployment (another verifying contract) is refused.
    function test_RegisterNode_RevertsWhenSignedForAnotherContract() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _signDigest(nodeA.privateKey, _deployVpn(safe).registrationDigest(alice, peerId));
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    function test_RegisterNode_RevertsWhenSignedForAnotherChain() public {
        bytes memory peerId = _peerId(nodeA);
        vm.chainId(block.chainid + 1);
        bytes memory sig = _sign(nodeA, alice);
        vm.chainId(block.chainid - 1);
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    /// @dev The same signature with s replaced by n - s (and v flipped) recovers the same key, but is refused.
    function test_RegisterNode_RevertsOnHighS() public {
        bytes memory peerId = _peerId(nodeA);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(nodeA.privateKey, vpn.registrationDigest(alice, peerId));
        bytes32 highS = bytes32(N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        assertEq(ecrecover(vpn.registrationDigest(alice, peerId), flippedV, r, highS), nodeA.addr); // still valid ECDSA
        bytes memory sig = abi.encodePacked(r, highS, flippedV);
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    /// @dev Decision 2026-12-21: v must be 27 or 28; go-ethereum's 0 or 1 is refused.
    function test_RegisterNode_RevertsWhenVIsZeroOrOne() public {
        bytes memory peerId = _peerId(nodeA);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(nodeA.privateKey, vpn.registrationDigest(alice, peerId));
        bytes memory sig = abi.encodePacked(r, s, v - 27);
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    function test_RegisterNode_RevertsWhenVOutOfRange() public {
        bytes memory peerId = _peerId(nodeA);
        (, bytes32 r, bytes32 s) = vm.sign(nodeA.privateKey, vpn.registrationDigest(alice, peerId));
        _expectRegisterRevert(
            alice, peerId, _y(nodeA), abi.encodePacked(r, s, uint8(29)), ISkypierVPN.InvalidNodeSignature.selector
        );
    }

    /// @dev Only the 65-byte form: the 64-byte EIP-2098 form of a valid signature is refused, as are other lengths.
    function test_RegisterNode_RevertsOnWrongSignatureLength() public {
        bytes memory peerId = _peerId(nodeA);
        (bytes32 r, bytes32 vs) = vm.signCompact(nodeA.privateKey, vpn.registrationDigest(alice, peerId));
        bytes memory sig = _sign(nodeA, alice);
        bytes[4] memory bad = [abi.encodePacked(r, vs), bytes(""), abi.encodePacked(sig, uint8(0)), _slice(sig, 64)];
        for (uint256 i = 0; i < bad.length; i++) {
            _expectRegisterRevert(alice, peerId, _y(nodeA), bad[i], ISkypierVPN.InvalidNodeSignature.selector);
        }
    }

    /// @dev libp2p's own Sign hashes with SHA-256: a signature over sha256 of the digest is refused.
    function test_RegisterNode_RevertsOnSha256Signature() public {
        bytes memory peerId = _peerId(nodeA);
        bytes32 digest = sha256(abi.encodePacked(vpn.registrationDigest(alice, peerId)));
        bytes memory sig = _signDigest(nodeA.privateKey, digest);
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    function test_RegisterNode_RevertsOnZeroSignature() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = abi.encodePacked(bytes32(0), bytes32(0), uint8(27));
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    // ---------------------------------------------------------------- the y coordinate

    /// @dev The other root, p - y, is on the curve but has the wrong parity.
    function test_RegisterNode_RevertsOnWrongParityY() public {
        bytes memory peerId = _peerId(nodeA);
        bytes32 otherY = bytes32(P - nodeA.publicKeyY);
        _expectRegisterRevert(alice, peerId, otherY, _sign(nodeA, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    /// @dev y + 2 has the right parity but isn't on the curve.
    function test_RegisterNode_RevertsOnOffCurveY() public {
        bytes memory peerId = _peerId(nodeA);
        bytes32 badY = bytes32(nodeA.publicKeyY + 2);
        _expectRegisterRevert(alice, peerId, badY, _sign(nodeA, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    /// @dev A y at or above p is refused, whatever its parity.
    function test_RegisterNode_RevertsOnYAtOrAbovePrime() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        bytes32[3] memory bad = [bytes32(P), bytes32(P + 1), bytes32(type(uint256).max)];
        for (uint256 i = 0; i < bad.length; i++) {
            _expectRegisterRevert(alice, peerId, bad[i], sig, ISkypierVPN.InvalidNodeKey.selector);
        }
    }

    function test_RegisterNode_RevertsOnZeroY() public {
        bytes memory peerId = _peerId(nodeA);
        _expectRegisterRevert(alice, peerId, bytes32(0), _sign(nodeA, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    /// @dev An x at or above p is refused even if the rest is well formed.
    function test_RegisterNode_RevertsOnXAbovePrime() public {
        bytes memory peerId = abi.encodePacked(SECP256K1_PEER_ID_PREFIX, uint8(0x02), bytes32(P));
        _expectRegisterRevert(alice, peerId, bytes32(uint256(2)), new bytes(65), ISkypierVPN.InvalidNodeKey.selector);
    }

    // Two curve points with a tiny coordinate, found by script, so x + p or y + p still fits in 32 bytes and is
    // congruent to a real coordinate. Nobody knows their private keys; they only test the key check.
    /// @dev y of the point with x = 1 (even).
    uint256 internal constant Y_OF_X1 = 0x4218f20ae6c646b363db68605822fb14264ca8d2587fdd6fbc750d587e76a7ee;
    /// @dev x of a point with y = 1.
    uint256 internal constant X_OF_Y1 = 0x1fe1e5ef3fceb5c135ab7741333ce5a6e80d68167653f6b2b24bcbcfaaaff507;

    function test_TinyCoordinatePointsAreOnCurve() public pure {
        assertEq(mulmod(Y_OF_X1, Y_OF_X1, P), 8); // 1^3 + 7
        assertEq(addmod(mulmod(mulmod(X_OF_Y1, X_OF_Y1, P), X_OF_Y1, P), 7, P), 1); // y^2 = 1
    }

    /// @dev The real points pass the key check and only fail the signature check.
    function test_RegisterNode_TinyCoordinatePointsPassKeyCheck() public {
        bytes memory sig = _sign(nodeA, alice);
        bytes memory id1 = _peerIdFromXY(1, Y_OF_X1);
        _expectRegisterRevert(alice, id1, bytes32(Y_OF_X1), sig, ISkypierVPN.InvalidNodeSignature.selector);
        bytes memory id2 = _peerIdFromXY(X_OF_Y1, 1);
        _expectRegisterRevert(alice, id2, bytes32(uint256(1)), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    /// @dev x = 1 + p is congruent to 1 and passes the curve check modulo p, but isn't below p.
    function test_RegisterNode_RevertsOnXCongruentButAbovePrime() public {
        bytes memory peerId = _peerIdFromXY(1 + P, Y_OF_X1);
        _expectRegisterRevert(alice, peerId, bytes32(Y_OF_X1), _sign(nodeA, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    /// @dev y = 1 + p is congruent to 1, has the even parity the PeerID claims, but isn't below p.
    function test_RegisterNode_RevertsOnYCongruentButAbovePrime() public {
        bytes memory peerId = _peerIdFromXY(X_OF_Y1, 1 + P);
        _expectRegisterRevert(alice, peerId, bytes32(1 + P), _sign(nodeA, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    /// @dev The key check comes before the signature check: a bad y with a bad signature reports the key.
    function test_RegisterNode_KeyCheckedBeforeSignature() public {
        bytes memory peerId = _peerId(nodeA);
        _expectRegisterRevert(alice, peerId, bytes32(0), "", ISkypierVPN.InvalidNodeKey.selector);
    }

    // ---------------------------------------------------------------- the PeerID form

    function test_RegisterNode_RevertsOnWrongLength() public {
        bytes memory good = _peerId(nodeA);
        bytes[3] memory bad = [_slice(good, 38), abi.encodePacked(good, uint8(0)), bytes("")];
        for (uint256 i = 0; i < bad.length; i++) {
            _expectRegisterRevert(alice, bad[i], _y(nodeA), _sign(nodeA, alice), ISkypierVPN.InvalidPeerId.selector);
        }
    }

    /// @dev Each of the six prefix bytes is checked: identity multihash, length, and the protobuf header.
    function test_RegisterNode_RevertsOnWrongPrefixByte() public {
        for (uint256 i = 0; i < 6; i++) {
            bytes memory peerId = _peerId(nodeA);
            peerId[i] = bytes1(uint8(peerId[i]) ^ 0x01);
            _expectRegisterRevert(alice, peerId, _y(nodeA), _sign(nodeA, alice), ISkypierVPN.InvalidPeerId.selector);
        }
    }

    /// @dev An Ed25519 PeerID (identity multihash of a 36-byte protobuf, Type 1) is refused.
    function test_RegisterNode_RevertsOnEd25519PeerId() public {
        bytes memory ed = abi.encodePacked(hex"002408011220", keccak256("an ed25519 key"));
        _expectRegisterRevert(alice, ed, _y(nodeA), _sign(nodeA, alice), ISkypierVPN.InvalidPeerId.selector);
    }

    /// @dev The compressed-key prefix must be 0x02 or 0x03: all 254 other values are refused. That includes SEC 1's
    /// uncompressed (0x04) and hybrid (0x06, 0x07) markers; accepting a hybrid one would give the same key a second
    /// node id.
    function test_RegisterNode_RevertsOnEveryOtherKeyPrefix() public {
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _sign(nodeA, alice);
        for (uint256 prefix = 0; prefix < 256; prefix++) {
            if (prefix == 0x02 || prefix == 0x03) continue;
            peerId[6] = bytes1(uint8(prefix));
            _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidPeerId.selector);
        }
    }

    // ---------------------------------------------------------------- order of the checks (ISkypierVPN.registerNode)

    /// @dev 1. The whitelist, even when every argument is bad.
    function test_RegisterNode_WhitelistCheckedFirst() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ISkypierVPN.NotWhitelisted.selector, stranger));
        vpn.registerNode("", stranger, bytes32(0), "");
    }

    /// @dev 2. The PeerID before the key: a bad prefix with a y that isn't below p.
    function test_RegisterNode_PeerIdCheckedBeforeKey() public {
        bytes memory peerId = _peerId(nodeA);
        peerId[0] = 0x12;
        _expectRegisterRevert(alice, peerId, bytes32(P), "", ISkypierVPN.InvalidPeerId.selector);
    }

    /// @dev 3. The signature before ownership and status: a caller without the node key's consent gets that
    /// error whether the PeerID is another operator's or its own.
    function test_RegisterNode_SignatureCheckedBeforeOwnershipAndStatus() public {
        _register(alice, nodeA);
        bytes memory peerId = _peerId(nodeA);
        bytes4 invalidSignature = ISkypierVPN.InvalidNodeSignature.selector;
        _expectRegisterRevert(bob, peerId, _y(nodeA), new bytes(65), invalidSignature);
        _expectRegisterRevert(alice, peerId, _y(nodeA), new bytes(65), invalidSignature);
    }

    /// @dev Flipping 0x02 and 0x03 names the other point with the same x: its parity no longer matches y.
    function test_RegisterNode_RevertsOnFlippedKeyPrefix() public {
        bytes memory peerId = _peerId(nodeA);
        peerId[6] = bytes1(uint8(peerId[6]) ^ 0x01);
        _expectRegisterRevert(alice, peerId, _y(nodeA), _sign(nodeA, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    function test_PeerIdConstants() public pure {
        assertEq(SECP256K1_PEER_ID_LENGTH, 39);
        assertEq(uint48(SECP256K1_PEER_ID_PREFIX), 0x002508021221);
    }

    // ---------------------------------------------------------------- fuzz

    /// @dev Any valid secp256k1 key registers once it signs for the operator, whatever its y parity.
    function testFuzz_AnyKeyRegisters(uint256 privateKey) public {
        privateKey = bound(privateKey, 1, N - 1);
        Vm.Wallet memory w = vm.createWallet(privateKey);
        bytes32 nodeId = _register(alice, w);
        assertEq(vpn.nodeOf(nodeId).nodeKey, w.addr);
        assertEq(nodeId, keccak256(_peerId(w)));
    }

    /// @dev Any y other than the key's own is refused.
    function testFuzz_OnlyTheKeysYIsAccepted(uint256 privateKey, bytes32 y) public {
        privateKey = bound(privateKey, 1, N - 1);
        Vm.Wallet memory w = vm.createWallet(privateKey);
        vm.assume(uint256(y) != w.publicKeyY);
        _expectRegisterRevert(alice, _peerId(w), y, _sign(w, alice), ISkypierVPN.InvalidNodeKey.selector);
    }

    /// @dev Any PeerID of another length is refused before anything else is looked at.
    function testFuzz_OtherLengthsRefused(bytes calldata peerId) public {
        vm.assume(peerId.length != SECP256K1_PEER_ID_LENGTH);
        _expectRegisterRevert(alice, peerId, _y(nodeA), _sign(nodeA, alice), ISkypierVPN.InvalidPeerId.selector);
    }

    /// @dev Any other signer's signature over the right digest is refused.
    function testFuzz_OtherSignerRefused(uint256 otherKey) public {
        otherKey = bound(otherKey, 1, N - 1);
        vm.assume(otherKey != nodeA.privateKey);
        bytes memory peerId = _peerId(nodeA);
        bytes memory sig = _signDigest(otherKey, vpn.registrationDigest(alice, peerId));
        _expectRegisterRevert(alice, peerId, _y(nodeA), sig, ISkypierVPN.InvalidNodeSignature.selector);
    }

    // ---------------------------------------------------------------- helpers

    function _expectRegisterRevert(address operator, bytes memory peerId, bytes32 y, bytes memory sig, bytes4 selector)
        internal
    {
        vm.prank(operator);
        vm.expectRevert(selector);
        vpn.registerNode(peerId, address(0), y, sig);
    }

    function _slice(bytes memory b, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            out[i] = b[i];
        }
    }
}
