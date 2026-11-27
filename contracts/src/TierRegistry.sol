// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title TierRegistry
/// @notice Lets any provider (API, merchant, dApp) publish, on-chain and verifiably, how it
///         prices and rate-limits AI agents by trust tier, and which agents it has banned.
/// @dev Permissionless and namespaced by `msg.sender`: a provider can only ever write its own
///      configuration, so there is no owner, no upgrade path and no shared mutable state.
///      Off-chain gateways read this as the source of truth and fall back to local config.
contract TierRegistry {
    /// @param name           Human readable tier label (e.g. "verified"). 1..32 bytes.
    /// @param minScore       Minimum reputation score (0..100) required to qualify for the tier.
    /// @param priceAtomic    Price per request in the payment token's atomic units. 0 = free.
    /// @param rateLimitPerMin Max requests per minute. 0 is invalid (use a ban instead).
    struct Tier {
        string name;
        uint8 minScore;
        uint128 priceAtomic;
        uint32 rateLimitPerMin;
    }

    /// @param unverifiedPriceAtomic Price charged to callers without an Agent ID.
    /// @param rejectUnverified      If true, callers without an Agent ID are refused outright.
    struct Policy {
        uint128 unverifiedPriceAtomic;
        uint32 unverifiedRateLimitPerMin;
        bool rejectUnverified;
        uint64 version;
    }

    uint256 public constant MAX_TIERS = 8;
    uint256 public constant MAX_NAME_LENGTH = 32;
    uint8 public constant MAX_SCORE = 100;

    mapping(address provider => Tier[]) private _tiers;
    mapping(address provider => Policy) private _policies;
    mapping(address provider => mapping(address agent => bool)) private _banned;

    event TiersUpdated(address indexed provider, uint64 version, uint256 tierCount);
    event PolicyUpdated(address indexed provider, uint64 version);
    event AgentBanStatusChanged(address indexed provider, address indexed agent, bool banned);

    error NoTiers();
    error TooManyTiers(uint256 count);
    error InvalidTierName(uint256 index);
    error ScoreOutOfRange(uint256 index, uint8 score);
    error TiersNotAscending(uint256 index);
    error ZeroRateLimit(uint256 index);
    error ZeroAddress();

    /// @notice Replace the caller's tier table. Tiers must be strictly ascending by `minScore`
    ///         and the first tier must have `minScore == 0` so every verified agent maps to one.
    function setTiers(Tier[] calldata tiers) external {
        uint256 n = tiers.length;
        if (n == 0) revert NoTiers();
        if (n > MAX_TIERS) revert TooManyTiers(n);

        for (uint256 i; i < n; ++i) {
            Tier calldata t = tiers[i];
            uint256 len = bytes(t.name).length;
            if (len == 0 || len > MAX_NAME_LENGTH) revert InvalidTierName(i);
            if (t.minScore > MAX_SCORE) revert ScoreOutOfRange(i, t.minScore);
            if (t.rateLimitPerMin == 0) revert ZeroRateLimit(i);
            if (i == 0) {
                if (t.minScore != 0) revert TiersNotAscending(0);
            } else if (t.minScore <= tiers[i - 1].minScore) {
                revert TiersNotAscending(i);
            }
        }

        delete _tiers[msg.sender];
        for (uint256 i; i < n; ++i) {
            _tiers[msg.sender].push(tiers[i]);
        }

        Policy storage p = _policies[msg.sender];
        unchecked {
            ++p.version;
        }
        emit TiersUpdated(msg.sender, p.version, n);
    }

    /// @notice Set how callers that hold no Agent ID are treated.
    function setPolicy(uint128 unverifiedPriceAtomic, uint32 unverifiedRateLimitPerMin, bool rejectUnverified)
        external
    {
        Policy storage p = _policies[msg.sender];
        p.unverifiedPriceAtomic = unverifiedPriceAtomic;
        p.unverifiedRateLimitPerMin = unverifiedRateLimitPerMin;
        p.rejectUnverified = rejectUnverified;
        unchecked {
            ++p.version;
        }
        emit PolicyUpdated(msg.sender, p.version);
    }

    /// @notice Ban or unban an agent address for the calling provider.
    function setBanned(address agent, bool banned) external {
        if (agent == address(0)) revert ZeroAddress();
        if (_banned[msg.sender][agent] == banned) return; // idempotent, no spurious event
        _banned[msg.sender][agent] = banned;
        emit AgentBanStatusChanged(msg.sender, agent, banned);
    }

    function getTiers(address provider) external view returns (Tier[] memory) {
        return _tiers[provider];
    }

    function getPolicy(address provider) external view returns (Policy memory) {
        return _policies[provider];
    }

    function isBanned(address provider, address agent) external view returns (bool) {
        return _banned[provider][agent];
    }

    /// @notice Resolve the tier index for a score, or `type(uint256).max` if the provider has
    ///         published no tiers. Highest tier whose `minScore <= score` wins.
    function tierIndexFor(address provider, uint8 score) external view returns (uint256) {
        Tier[] storage ts = _tiers[provider];
        uint256 n = ts.length;
        if (n == 0) return type(uint256).max;
        uint256 idx;
        for (uint256 i; i < n; ++i) {
            if (ts[i].minScore <= score) idx = i;
            else break;
        }
        return idx;
    }
}
