"""SocialLens MCP server.

Gives an AI agent (Claude Code, Cursor, Codex and other MCP clients) read
access to public social media data through the SocialLens API.

Transport: stdio. The MCP client starts this file as a local process.
Auth: the API key is read only from the SOCIALLENS_API_KEY environment variable.
API base URL: https://api.sociallens.dev/v1
"""

import logging
import os
import sys
from typing import Any

import httpx

try:
    # mcp 2.x: the high level server class is called MCPServer.
    from mcp.server.mcpserver import MCPServer
    from mcp.server.mcpserver.exceptions import ToolError
except ImportError:
    # mcp 1.x: the same class under its previous name, FastMCP.
    from mcp.server.fastmcp import FastMCP as MCPServer
    from mcp.server.fastmcp.exceptions import ToolError

API_BASE_URL = "https://api.sociallens.dev/v1"
API_KEY_ENV = "SOCIALLENS_API_KEY"
REQUEST_TIMEOUT_SECONDS = 60.0
USER_AGENT = "sociallens-mcp/1.0"

# Networks the SocialLens API reads. Checked before any request is sent.
VALID_PLATFORMS = (
    "instagram",
    "tiktok",
    "x",
    "reddit",
    "youtube",
    "facebook",
    "linkedin",
    "threads",
    "pinterest",
)

# LinkedIn profiles can be read as a company page or as a person.
LINKEDIN_TYPES = ("company", "person")

# Fixed messages for the errors an agent is most likely to hit.
ERROR_MESSAGES = {
    401: "Invalid API key, check your SOCIALLENS_API_KEY",
    402: "No credits left, get more at https://sociallens.dev",
    503: "The source is temporarily unavailable, try again later",
}
UNREACHABLE_MESSAGE = "Could not reach the SocialLens API"

# httpx logs every request at INFO level. Keep the MCP client logs quiet.
logging.getLogger("httpx").setLevel(logging.WARNING)

mcp = MCPServer(
    "sociallens",
    instructions=(
        "Read public social media data through the SocialLens API: profiles, "
        "single posts, the recent posts of a profile, comments, and TikTok "
        "follower and following lists. Every tool returns the JSON of the API "
        "unchanged. A successful read costs 1 credit of the configured key. "
        "check_api_key is free. Valid platforms: " + ", ".join(VALID_PLATFORMS) + "."
    ),
)


def _api_key() -> str:
    """Return the API key from the environment, or fail with a clear message."""
    key = os.environ.get(API_KEY_ENV, "").strip()
    if not key:
        raise ToolError(
            "SOCIALLENS_API_KEY is not set. Get a free key at "
            "https://sociallens.dev/register and pass it in the env of this MCP server."
        )
    return key


def _check_platform(platform: str) -> str:
    """Normalize the platform name and reject anything the API does not read."""
    value = (platform or "").strip().lower()
    if value not in VALID_PLATFORMS:
        raise ToolError(
            f"Invalid platform '{platform}'. Valid platforms: " + ", ".join(VALID_PLATFORMS)
        )
    return value


def _require_tiktok(platform: str, what: str) -> None:
    """Follower and following lists exist only for TikTok. Fail before calling the API."""
    if platform != "tiktok":
        raise ToolError(
            f"{what} is TikTok only. For the count on other networks, use get_profile."
        )


def _params(**values: Any) -> dict[str, Any]:
    """Keep only the query parameters that were actually filled in."""
    return {name: value for name, value in values.items() if value is not None}


def _client() -> httpx.AsyncClient:
    """Build the HTTP client. Kept in one place so it is easy to replace in tests."""
    return httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS)


def _describe_error(response: httpx.Response) -> str:
    """Turn an error response into one readable line, using the API's own message."""
    try:
        body = response.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        details = ": ".join(str(part) for part in (body.get("error"), body.get("message")) if part)
        if details:
            return f"SocialLens API error {response.status_code}: {details}"
    return f"SocialLens API error {response.status_code}"


async def _get(path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    """Send one GET to the SocialLens API and return its JSON untouched."""
    headers = {
        "Authorization": f"Bearer {_api_key()}",
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    try:
        async with _client() as client:
            response = await client.get(API_BASE_URL + path, params=params, headers=headers)
    except httpx.RequestError:
        # Timeouts, DNS failures, refused connections and other transport errors.
        raise ToolError(UNREACHABLE_MESSAGE) from None

    if response.status_code == 200:
        try:
            return response.json()
        except ValueError:
            raise ToolError("The SocialLens API returned a response that is not JSON") from None

    if response.status_code in ERROR_MESSAGES:
        raise ToolError(ERROR_MESSAGES[response.status_code])
    raise ToolError(_describe_error(response))


@mcp.tool()
async def get_profile(
    platform: str,
    username: str,
    type: str | None = None,
    fresh: bool = False,
) -> dict[str, Any]:
    """Read one public social media profile: follower count, following, bio, verified and private flags.

    Use this for any question about the size of an account's audience or its basic
    public profile data, on any of the 9 networks.

    Args:
        platform: One of instagram, tiktok, x, reddit, youtube, facebook, linkedin,
            threads, pinterest.
        username: The public handle, with or without the leading @. On reddit send
            a subreddit name. On linkedin send a company or person name, or the
            full linkedin.com URL. On facebook the full page URL also works.
        type: LinkedIn only. "company" (the default) or "person". Not needed when
            username is a full linkedin.com URL.
        fresh: Optional. Sends fresh=1. Every read is already live, so it changes
            nothing today.

    Returns:
        The JSON of GET /profile, unchanged. Main fields: exists, username, platform,
        nickname, verified, private, followers, followers_rounded, is_exact, following,
        likes, videos, bio, avatar, id, created_at, fetched_at and credits.
        followers is the count the network exposes. is_exact is false when the network
        only publishes a rounded number (YouTube). exists false means the profile was
        not found. Reddit answers with subreddit fields (name, active_users,
        weekly_contributions) and LinkedIn with company or person fields.
        A successful read costs 1 credit.
    """
    checked_platform = _check_platform(platform)
    if type is not None and type.strip().lower() not in LINKEDIN_TYPES:
        raise ToolError("Invalid type. Use company or person (LinkedIn only).")
    return await _get(
        "/profile",
        _params(
            platform=checked_platform,
            username=username,
            type=type.strip().lower() if type is not None else None,
            fresh="1" if fresh else None,
        ),
    )


@mcp.tool()
async def get_post(platform: str, url: str, fresh: bool = False) -> dict[str, Any]:
    """Read the public metrics of one post or video by its URL: likes, views, comments, shares.

    Use this when you have the link of a specific post and need its numbers,
    author, caption or publish date. Works on every network except LinkedIn.

    Args:
        platform: One of instagram, tiktok, x, reddit, youtube, facebook, threads,
            pinterest. It must match the domain of the URL.
        url: The full public URL of the post or video, starting with https://.
        fresh: Optional. Sends fresh=1. Every read is already live, so it changes
            nothing today.

    Returns:
        The JSON of GET /post, unchanged. Main fields: exists, id, url, platform,
        author (username, name, verified), caption, published_at, likes, views,
        comments, shares, is_exact, likes_hidden, fetched_at and credits. YouTube also
        sends description and Pinterest sends saves. A counter the platform does not
        expose comes as null, never 0. exists false means the post was not found.
    """
    return await _get(
        "/post",
        _params(platform=_check_platform(platform), url=url, fresh="1" if fresh else None),
    )


@mcp.tool()
async def get_profile_posts(
    platform: str,
    username: str,
    limit: int | None = None,
    cursor: str | None = None,
) -> dict[str, Any]:
    """Read the recent public posts or videos of a profile, each with its own counters.

    Use this to see what an account posted lately and how each post performed,
    for example to compute an average engagement. One call returns one page from
    the platform and costs 1 credit.

    Args:
        platform: One of instagram, tiktok, x, reddit, youtube, facebook, linkedin,
            threads, pinterest.
        username: The public handle, as in get_profile. On reddit send a subreddit
            name. On pinterest send the full URL of a board. On linkedin only
            company pages have posts.
        limit: Optional, 1 to 50, default 10. It only trims the page, it does not
            fetch more pages.
        cursor: Optional. The next_cursor of the previous response, to read the next
            page. Pagination works on Facebook, Reddit and Pinterest boards. On the
            other networks next_cursor comes as null.

    Returns:
        The JSON of GET /profile-posts, unchanged. Main fields: exists, username,
        platform, private, count, has_more, next_cursor, is_exact and posts. Each
        post has id, url, caption, published_at, likes, views, comments, shares and
        likes_hidden.
    """
    return await _get(
        "/profile-posts",
        _params(
            platform=_check_platform(platform),
            username=username,
            limit=limit,
            cursor=cursor,
        ),
    )


@mcp.tool()
async def get_post_comments(
    platform: str,
    url: str,
    limit: int | None = None,
    cursor: str | None = None,
) -> dict[str, Any]:
    """Read the public comments of one post or video.

    Use this to see what people wrote under a post: text, author, likes and reply
    count of each comment. Available on TikTok, Instagram, YouTube, Facebook and
    Reddit. One call returns one page and costs 1 credit.

    Args:
        platform: One of tiktok, instagram, youtube, facebook, reddit. It must match
            the domain of the URL.
        url: The full public URL of the post or video, starting with https://.
        limit: Optional, 1 to 100, default 20. It only trims the page, it does not
            fetch more pages.
        cursor: Optional. The next_cursor of the previous response, to read the next
            page. Pagination works on Facebook only. On the other networks
            next_cursor comes as null.

    Returns:
        The JSON of GET /post-comments, unchanged. Main fields: exists, url, platform,
        count, total, has_more, next_cursor and comments. Each comment has id, text,
        author (username, name, verified), likes, replies and published_at. replies
        is always null on Reddit.
    """
    return await _get(
        "/post-comments",
        _params(
            platform=_check_platform(platform),
            url=url,
            limit=limit,
            cursor=cursor,
        ),
    )


@mcp.tool()
async def get_followers(platform: str, username: str, cursor: str | None = None) -> dict[str, Any]:
    """List the accounts that follow a TikTok profile. TikTok only.

    Use this when you need the follower accounts themselves, not just the number.
    For the follower count on any network, use get_profile instead. One call
    returns one page of accounts and costs 1 credit.

    Args:
        platform: Must be tiktok. Any other platform returns an error without
            calling the API.
        username: The public TikTok handle, with or without the leading @.
        cursor: Optional. The next_cursor of the previous response, to read the next
            page. Leave it out on the first call.

    Returns:
        The JSON of GET /followers, unchanged. Main fields: exists, username,
        platform, total, count, has_more, next_cursor and users. Each user has
        username, nickname, user_id, sec_uid, verified, followers, following, posts,
        region, avatar and signature.
    """
    checked_platform = _check_platform(platform)
    _require_tiktok(checked_platform, "followers")
    return await _get(
        "/followers",
        _params(platform=checked_platform, username=username, cursor=cursor),
    )


@mcp.tool()
async def get_following(platform: str, username: str, cursor: str | None = None) -> dict[str, Any]:
    """List the accounts a TikTok profile follows. TikTok only.

    Use this when you need the accounts a profile follows, not just the number.
    For the following count on any network, use get_profile instead. One call
    returns one page of accounts and costs 1 credit.

    Args:
        platform: Must be tiktok. Any other platform returns an error without
            calling the API.
        username: The public TikTok handle, with or without the leading @.
        cursor: Optional. The next_cursor of the previous response, to read the next
            page. Leave it out on the first call.

    Returns:
        The JSON of GET /following, unchanged. Main fields: exists, username,
        platform, total, count, has_more, next_cursor and users. Each user has
        username, nickname, user_id, sec_uid, verified, followers, following, posts,
        region, avatar and signature.
    """
    checked_platform = _check_platform(platform)
    _require_tiktok(checked_platform, "following")
    return await _get(
        "/following",
        _params(platform=checked_platform, username=username, cursor=cursor),
    )


@mcp.tool()
async def check_api_key() -> dict[str, Any]:
    """Check that the configured SocialLens API key works. Free, it costs no credits.

    Use this first when a call fails with an auth error, or to confirm the setup.

    Returns:
        The JSON of GET /ping, unchanged: ok (true) and user_id.
    """
    return await _get("/ping")


def main() -> None:
    """Start the server on stdio. Refuses to start without the API key."""
    if not os.environ.get(API_KEY_ENV, "").strip():
        print(
            "Error: the SOCIALLENS_API_KEY environment variable is not set. "
            "Get a free key at https://sociallens.dev/register and pass it in the "
            "env block of your MCP client config.",
            file=sys.stderr,
        )
        sys.exit(1)
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
