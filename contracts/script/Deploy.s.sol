// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TierRegistry} from "../src/TierRegistry.sol";
import {MockAgentID} from "../src/mocks/MockAgentID.sol";
import {MockReputationRegistry} from "../src/mocks/MockReputationRegistry.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// @notice Always deploys TierRegistry. Dev/test mocks are opt-in, one flag each, so a testnet
///         deployment can use the real Agent ID collection and only mock what does not exist yet.
///
///   DEPLOY_MOCK_AGENT_ID=true    MockAgentID          (skip if you have the real collection)
///   DEPLOY_MOCK_REPUTATION=true  MockReputationRegistry (skip if you use the real ERC-8004 registry)
///   DEPLOY_MOCK_USDC=true        MockUSDC (EIP-3009)  (skip if you have a real EIP-3009 token)
///   DEPLOY_MOCKS=true            shorthand for all three
///
/// Usage:
///   forge script script/Deploy.s.sol --rpc-url $RPC_URL --private-key $DEPLOYER_KEY --broadcast
///
/// Mocks are refused on BSC mainnet (chain id 56).
contract Deploy is Script {
    function run() external {
        bool all = vm.envOr("DEPLOY_MOCKS", false);
        bool mockId = all || vm.envOr("DEPLOY_MOCK_AGENT_ID", false);
        bool mockRep = all || vm.envOr("DEPLOY_MOCK_REPUTATION", false);
        bool mockUsdc = all || vm.envOr("DEPLOY_MOCK_USDC", false);
        require(!(mockId || mockRep || mockUsdc) || block.chainid != 56, "refusing to deploy mocks on BSC mainnet");

        vm.startBroadcast();
        TierRegistry registry = new TierRegistry();
        console2.log("TIER_REGISTRY=", address(registry));

        if (mockId) console2.log("AGENT_ID_COLLECTION=", address(new MockAgentID()));
        if (mockRep) console2.log("REPUTATION_REGISTRY=", address(new MockReputationRegistry()));
        if (mockUsdc) console2.log("PAYMENT_ASSET=", address(new MockUSDC()));
        vm.stopBroadcast();
    }
}
