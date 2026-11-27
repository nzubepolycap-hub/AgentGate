// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TierRegistry} from "../src/TierRegistry.sol";

contract TierRegistryTest is Test {
    TierRegistry internal reg;
    address internal provider = makeAddr("provider");
    address internal other = makeAddr("other");
    address internal agent = makeAddr("agent");

    event TiersUpdated(address indexed provider, uint64 version, uint256 tierCount);
    event AgentBanStatusChanged(address indexed provider, address indexed agent, bool banned);

    function setUp() public {
        reg = new TierRegistry();
    }

    function _valid() internal pure returns (TierRegistry.Tier[] memory t) {
        t = new TierRegistry.Tier[](3);
        t[0] = TierRegistry.Tier("verified", 0, 5_000, 30);
        t[1] = TierRegistry.Tier("trusted", 50, 1_000, 120);
        t[2] = TierRegistry.Tier("elite", 90, 0, 600);
    }

    function test_setTiers_storesAndBumpsVersion() public {
        vm.expectEmit(true, false, false, true);
        emit TiersUpdated(provider, 1, 3);
        vm.prank(provider);
        reg.setTiers(_valid());

        TierRegistry.Tier[] memory got = reg.getTiers(provider);
        assertEq(got.length, 3);
        assertEq(got[1].name, "trusted");
        assertEq(got[2].priceAtomic, 0);
        assertEq(reg.getPolicy(provider).version, 1);
    }

    function test_setTiers_replacesPreviousTable() public {
        vm.startPrank(provider);
        reg.setTiers(_valid());
        TierRegistry.Tier[] memory one = new TierRegistry.Tier[](1);
        one[0] = TierRegistry.Tier("all", 0, 1, 1);
        reg.setTiers(one);
        vm.stopPrank();
        assertEq(reg.getTiers(provider).length, 1);
        assertEq(reg.getPolicy(provider).version, 2);
    }

    function test_providersAreIsolated() public {
        vm.prank(provider);
        reg.setTiers(_valid());
        assertEq(reg.getTiers(other).length, 0);
        vm.prank(provider);
        reg.setBanned(agent, true);
        assertFalse(reg.isBanned(other, agent));
    }

    function test_revert_empty() public {
        vm.prank(provider);
        vm.expectRevert(TierRegistry.NoTiers.selector);
        reg.setTiers(new TierRegistry.Tier[](0));
    }

    function test_revert_tooMany() public {
        TierRegistry.Tier[] memory t = new TierRegistry.Tier[](9);
        for (uint256 i; i < 9; ++i) {
            t[i] = TierRegistry.Tier("t", uint8(i * 10), 1, 1);
        }
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.TooManyTiers.selector, 9));
        reg.setTiers(t);
    }

    function test_revert_firstTierMustStartAtZero() public {
        TierRegistry.Tier[] memory t = _valid();
        t[0].minScore = 10;
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.TiersNotAscending.selector, 0));
        reg.setTiers(t);
    }

    function test_revert_notStrictlyAscending() public {
        TierRegistry.Tier[] memory t = _valid();
        t[2].minScore = 50;
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.TiersNotAscending.selector, 2));
        reg.setTiers(t);
    }

    function test_revert_scoreOutOfRange() public {
        TierRegistry.Tier[] memory t = _valid();
        t[2].minScore = 101;
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.ScoreOutOfRange.selector, 2, 101));
        reg.setTiers(t);
    }

    function test_revert_zeroRateLimit() public {
        TierRegistry.Tier[] memory t = _valid();
        t[1].rateLimitPerMin = 0;
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.ZeroRateLimit.selector, 1));
        reg.setTiers(t);
    }

    function test_revert_badName() public {
        TierRegistry.Tier[] memory t = _valid();
        t[0].name = "";
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.InvalidTierName.selector, 0));
        reg.setTiers(t);
        t[0].name = "0123456789012345678901234567890123"; // 34 bytes
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TierRegistry.InvalidTierName.selector, 0));
        reg.setTiers(t);
    }

    function test_policy() public {
        vm.prank(provider);
        reg.setPolicy(100_000, 2, true);
        TierRegistry.Policy memory p = reg.getPolicy(provider);
        assertEq(p.unverifiedPriceAtomic, 100_000);
        assertEq(p.unverifiedRateLimitPerMin, 2);
        assertTrue(p.rejectUnverified);
        assertEq(p.version, 1);
    }

    function test_ban_unban_idempotent() public {
        vm.startPrank(provider);
        vm.expectEmit(true, true, false, true);
        emit AgentBanStatusChanged(provider, agent, true);
        reg.setBanned(agent, true);
        assertTrue(reg.isBanned(provider, agent));

        vm.recordLogs();
        reg.setBanned(agent, true); // no-op
        assertEq(vm.getRecordedLogs().length, 0);

        reg.setBanned(agent, false);
        assertFalse(reg.isBanned(provider, agent));
        vm.stopPrank();
    }

    function test_revert_banZeroAddress() public {
        vm.prank(provider);
        vm.expectRevert(TierRegistry.ZeroAddress.selector);
        reg.setBanned(address(0), true);
    }

    function test_tierIndexFor() public {
        assertEq(reg.tierIndexFor(provider, 50), type(uint256).max);
        vm.prank(provider);
        reg.setTiers(_valid());
        assertEq(reg.tierIndexFor(provider, 0), 0);
        assertEq(reg.tierIndexFor(provider, 49), 0);
        assertEq(reg.tierIndexFor(provider, 50), 1);
        assertEq(reg.tierIndexFor(provider, 89), 1);
        assertEq(reg.tierIndexFor(provider, 90), 2);
        assertEq(reg.tierIndexFor(provider, 100), 2);
    }

    /// @dev Fuzz: tierIndexFor is monotonic in score and always lands on a tier that qualifies.
    function testFuzz_tierIndexMonotonic(uint8 a, uint8 b) public {
        vm.prank(provider);
        reg.setTiers(_valid());
        (uint8 lo, uint8 hi) = a <= b ? (a, b) : (b, a);
        uint256 il = reg.tierIndexFor(provider, lo);
        uint256 ih = reg.tierIndexFor(provider, hi);
        assertLe(il, ih);
        TierRegistry.Tier[] memory t = reg.getTiers(provider);
        assertLe(t[ih].minScore, hi);
        if (ih + 1 < t.length) assertGt(t[ih + 1].minScore, hi);
    }
}
