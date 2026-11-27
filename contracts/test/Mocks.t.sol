// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockAgentID} from "../src/mocks/MockAgentID.sol";
import {MockReputationRegistry} from "../src/mocks/MockReputationRegistry.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

contract MockAgentIDTest is Test {
    MockAgentID internal id;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        id = new MockAgentID();
    }

    function test_claim_mintsAndResolves() public {
        vm.prank(alice);
        uint256 tid = id.claim("alice-bot");
        assertEq(tid, 1);
        assertEq(id.ownerOf(1), alice);
        assertEq(id.balanceOf(alice), 1);
        assertEq(id.nameOf(1), "alice-bot");
        assertEq(id.tokenOfName("alice-bot"), 1);
        assertEq(id.tokenOfOwnerByIndex(alice, 0), 1);
        assertEq(id.tokenOfName("nobody"), 0);
    }

    function test_claim_rejectsDuplicate() public {
        vm.prank(alice);
        id.claim("dup");
        vm.prank(bob);
        vm.expectRevert(MockAgentID.NameTaken.selector);
        id.claim("dup");
    }

    function test_claim_rejectsInvalidNames() public {
        string[6] memory bad = ["a", "-ab", "ab-", "Ab", "a b", "0123456789012345678901234567890123"];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(MockAgentID.InvalidName.selector);
            id.claim(bad[i]);
        }
    }
}

contract MockReputationRegistryTest is Test {
    MockReputationRegistry internal rep;
    address internal c1 = makeAddr("c1");
    address internal c2 = makeAddr("c2");

    function setUp() public {
        rep = new MockReputationRegistry();
    }

    function test_summary_averagesTrustedClientsOnly() public {
        vm.prank(c1);
        rep.giveFeedback(1, 80, 0, "quality", "");
        vm.prank(c1);
        rep.giveFeedback(1, 60, 0, "quality", "");
        vm.prank(c2);
        rep.giveFeedback(1, 0, 0, "quality", ""); // untrusted spammer

        address[] memory trusted = new address[](1);
        trusted[0] = c1;
        (uint64 count, int128 value, uint8 dec) = rep.getSummary(1, trusted, "", "");
        assertEq(count, 2);
        assertEq(dec, 2);
        assertEq(value, 7000); // 70.00
    }

    function test_summary_tagFilterAndDecimals() public {
        vm.startPrank(c1);
        rep.giveFeedback(2, 855, 1, "speed", ""); // 85.5
        rep.giveFeedback(2, 10, 0, "other", "");
        vm.stopPrank();
        address[] memory cs = new address[](1);
        cs[0] = c1;
        (uint64 count, int128 value,) = rep.getSummary(2, cs, "speed", "");
        assertEq(count, 1);
        assertEq(value, 8550);
    }

    function test_summary_empty() public view {
        address[] memory cs = new address[](1);
        cs[0] = c1;
        (uint64 count, int128 value,) = rep.getSummary(9, cs, "", "");
        assertEq(count, 0);
        assertEq(value, 0);
    }
}

contract MockUSDCTest is Test {
    MockUSDC internal usdc;
    uint256 internal payerKey = 0xA11CE;
    address internal payer;
    address internal merchant = makeAddr("merchant");

    function setUp() public {
        usdc = new MockUSDC();
        payer = vm.addr(payerKey);
        usdc.mint(payer, 1_000_000);
        vm.warp(1_700_000_000);
    }

    function _sign(address to, uint256 value, uint256 va, uint256 vb, bytes32 nonce)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash =
            keccak256(abi.encode(usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), payer, to, value, va, vb, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_transferWithAuthorization_happyPath() public {
        bytes32 n = keccak256("n1");
        bytes memory sig = _sign(merchant, 10_000, block.timestamp - 1, block.timestamp + 60, n);
        usdc.transferWithAuthorization(payer, merchant, 10_000, block.timestamp - 1, block.timestamp + 60, n, sig);
        assertEq(usdc.balanceOf(merchant), 10_000);
        assertTrue(usdc.authorizationState(payer, n));
    }

    function test_replayReverts() public {
        bytes32 n = keccak256("n1");
        bytes memory sig = _sign(merchant, 10_000, block.timestamp - 1, block.timestamp + 60, n);
        usdc.transferWithAuthorization(payer, merchant, 10_000, block.timestamp - 1, block.timestamp + 60, n, sig);
        vm.expectRevert(MockUSDC.AuthorizationAlreadyUsed.selector);
        usdc.transferWithAuthorization(payer, merchant, 10_000, block.timestamp - 1, block.timestamp + 60, n, sig);
    }

    function test_expiredAndNotYetValid() public {
        bytes32 n = keccak256("n2");
        bytes memory sig = _sign(merchant, 1, block.timestamp - 10, block.timestamp - 1, n);
        vm.expectRevert(MockUSDC.AuthorizationExpired.selector);
        usdc.transferWithAuthorization(payer, merchant, 1, block.timestamp - 10, block.timestamp - 1, n, sig);

        bytes memory sig2 = _sign(merchant, 1, block.timestamp + 5, block.timestamp + 60, n);
        vm.expectRevert(MockUSDC.AuthorizationNotYetValid.selector);
        usdc.transferWithAuthorization(payer, merchant, 1, block.timestamp + 5, block.timestamp + 60, n, sig2);
    }

    function test_tamperedAmountReverts() public {
        bytes32 n = keccak256("n3");
        bytes memory sig = _sign(merchant, 100, block.timestamp - 1, block.timestamp + 60, n);
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        usdc.transferWithAuthorization(payer, merchant, 101, block.timestamp - 1, block.timestamp + 60, n, sig);
    }
}
