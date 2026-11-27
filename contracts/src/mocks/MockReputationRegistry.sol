// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MockReputationRegistry
/// @notice TEST/DEV ONLY. Mirrors the *read* surface of the ERC-8004 Reputation Registry
///         (`getSummary`) so AgentGate's adapter can be exercised without the real deployment.
///         `giveFeedback` is simplified: the real registry gates it with agent-owner authorisation.
contract MockReputationRegistry {
    struct Feedback {
        int128 value;
        uint8 decimals;
        bytes32 tag1;
        bytes32 tag2;
    }

    mapping(uint256 agentId => mapping(address client => Feedback[])) private _feedback;

    event NewFeedback(uint256 indexed agentId, address indexed client, int128 value, uint8 decimals);

    error DecimalsTooLarge();

    function giveFeedback(uint256 agentId, int128 value, uint8 decimals, string calldata tag1, string calldata tag2)
        external
    {
        if (decimals > 18) revert DecimalsTooLarge();
        _feedback[agentId][msg.sender].push(
            Feedback(value, decimals, keccak256(bytes(tag1)), keccak256(bytes(tag2)))
        );
        emit NewFeedback(agentId, msg.sender, value, decimals);
    }

    /// @dev Same signature/returns as ERC-8004 draft. Averages values, normalised to 18 dp
    ///      internally and reported with `summaryValueDecimals = 2`.
    function getSummary(uint256 agentId, address[] calldata clientAddresses, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        int256 total;
        for (uint256 i; i < clientAddresses.length; ++i) {
            (int256 sum, uint64 n) = _accumulate(agentId, clientAddresses[i], tag1, tag2);
            total += sum;
            count += n;
        }
        summaryValueDecimals = 2;
        if (count > 0) {
            summaryValue = int128((total / int256(uint256(count))) / int256(10 ** 16));
        }
    }

    function _accumulate(uint256 agentId, address client, string calldata tag1, string calldata tag2)
        private
        view
        returns (int256 sum, uint64 n)
    {
        bytes32 t1 = bytes(tag1).length == 0 ? bytes32(0) : keccak256(bytes(tag1));
        bytes32 t2 = bytes(tag2).length == 0 ? bytes32(0) : keccak256(bytes(tag2));
        Feedback[] storage fs = _feedback[agentId][client];
        for (uint256 j; j < fs.length; ++j) {
            Feedback storage f = fs[j];
            if (t1 != 0 && f.tag1 != t1) continue;
            if (t2 != 0 && f.tag2 != t2) continue;
            sum += int256(f.value) * int256(10 ** (18 - f.decimals));
            ++n;
        }
    }
}
