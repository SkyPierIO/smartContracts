// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SkypierVPN} from "../../src/SkypierVPN.sol";

/// @notice Test-only second version of SkypierVPN, used to check that an upgrade keeps stored data.
/// @dev Adds one field in its own ERC-7201 namespace, a reinitializer and a version getter. Never deployed.
contract SkypierVPNV2Mock is SkypierVPN {
    /// @custom:storage-location erc7201:skypier.test.SkypierVPNV2
    struct V2Layout {
        uint256 marker;
    }

    /// @dev keccak256(abi.encode(uint256(keccak256("skypier.test.SkypierVPNV2")) - 1)) & ~bytes32(uint256(0xff)),
    /// computed by script.
    bytes32 internal constant V2_SLOT = 0x27e5186bceea20e92d83f9401929415ab5ed64b1c44002d9438b12e5c705d700;

    /// @notice Runs once, during the upgrade.
    function initializeV2(uint256 marker_) external reinitializer(2) {
        _v2().marker = marker_;
    }

    /// @notice The value set by {initializeV2}.
    function marker() external view returns (uint256) {
        return _v2().marker;
    }

    /// @notice The implementation version.
    function version() external pure returns (uint256) {
        return 2;
    }

    function _v2() private pure returns (V2Layout storage l) {
        bytes32 slot = V2_SLOT;
        assembly {
            l.slot := slot
        }
    }
}
