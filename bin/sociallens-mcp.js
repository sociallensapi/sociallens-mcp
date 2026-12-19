#!/usr/bin/env node
/**
 * SocialLens MCP server.
 *
 * Exposes the SocialLens API (public social media data from 17 networks) as
 * Model Context Protocol tools, so MCP clients like Claude Desktop and Cursor
 * can pull live profile, post, comment, search, ads, transcript, email and
 * demographics data.
 *
 * Auth: set SOCIALLENS_API_KEY in the environment (get a key at
 * https://sociallens.dev, 250 free credits on signup). Most reads cost 1 credit;
 * creator emails (find_emails) cost 2; check_api_key is free; errors are never
 * charged.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "0.2.2";
const API_BASE = (process.env.SOCIALLENS_API_BASE || "https://api.sociallens.dev").replace(/\/+$/, "");
const API_KEY = process.env.SOCIALLENS_API_KEY || "";

// ---- platform enums (the documented API surface) -------------------------

const PROFILE_PLATFORMS = [
  "instagram", "tiktok", "x", "reddit", "youtube", "facebook", "linkedin",
  "threads", "pinterest", "telegram", "bluesky", "truthsocial", "cosmos",
  "soundcloud", "kwai", "github", "spotify",
];
// /post supports every profile platform except LinkedIn.
const POST_PLATFORMS = PROFILE_PLATFORMS.filter((p) => p !== "linkedin");
const PROFILE_POSTS_PLATFORMS = [
  "instagram", "tiktok", "x", "reddit", "youtube", "facebook", "threads",
  "bluesky", "truthsocial",
];
const COMMENTS_PLATFORMS = ["tiktok", "instagram", "youtube", "facebook", "reddit"];
const SEARCH_PLATFORMS = ["tiktok", "instagram", "threads", "youtube", "x", "reddit"];
const TRANSCRIPT_PLATFORMS = ["youtube", "tiktok", "instagram", "x", "reddit", "facebook", "rumble"];
const EMAILS_PLATFORMS = ["instagram", "tiktok", "youtube", "x", "facebook"];
const ADS_PLATFORMS = ["facebook", "linkedin", "tiktok", "google"];
// /profiles (bulk) supports these 7 networks.
const BULK_PLATFORMS = ["tiktok", "instagram", "youtube", "x", "facebook", "threads", "pinterest"];
const CACHE_AGES = ["1d", "3d", "7d", "14d", "30d"];

// ---- HTTP helper ----------------------------------------------------------

async function call(path, params = {}) {
  if (!API_KEY) {
    return {
      isError: true,
      text:
        "SOCIALLENS_API_KEY is not set. Add your SocialLens API key to the MCP " +
        "server environment (env SOCIALLENS_API_KEY). Get one at https://sociallens.dev.",
    };
  }
  const url = new URL(API_BASE + "/v1" + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + API_KEY,
        Accept: "application/json",
        "User-Agent": "sociallens-mcp/" + VERSION,
      },
    });
  } catch (e) {
    return { isError: true, text: "Network error reaching SocialLens: " + (e?.message || String(e)) };
  }
  const body = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = body;
  }
  if (!res.ok) {
    const msg = typeof parsed === "object" ? JSON.stringify(parsed, null, 2) : String(parsed);
    return { isError: true, text: "SocialLens API error (HTTP " + res.status + "):\n" + msg };
  }
  return { isError: false, text: typeof parsed === "object" ? JSON.stringify(parsed, null, 2) : String(parsed) };
}

async function callPost(path, body) {
  if (!API_KEY) {
    return {
      isError: true,
      text:
        "SOCIALLENS_API_KEY is not set. Add your SocialLens API key to the MCP " +
        "server environment (env SOCIALLENS_API_KEY). Get one at https://sociallens.dev.",
    };
  }
  let res;
  try {
    res = await fetch(API_BASE + "/v1" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + API_KEY,
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "sociallens-mcp/" + VERSION,
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { isError: true, text: "Network error reaching SocialLens: " + (e?.message || String(e)) };
  }
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const msg = typeof parsed === "object" ? JSON.stringify(parsed, null, 2) : String(parsed);
    return { isError: true, text: "SocialLens API error (HTTP " + res.status + "):\n" + msg };
  }
  return { isError: false, text: typeof parsed === "object" ? JSON.stringify(parsed, null, 2) : String(parsed) };
}

function result(r) {
  return { content: [{ type: "text", text: r.text }], isError: !!r.isError };
}

// ---- server ---------------------------------------------------------------

const server = new McpServer({ name: "sociallens", version: VERSION });

const freshArg = { fresh: z.boolean().optional().describe("Bypass cache and fetch live data (may cost extra latency).") };
const cacheArg = { cache_max_age: z.enum(CACHE_AGES).optional().describe("Accept cached data up to this age.") };

server.registerTool(
  "get_profile",
  {
    title: "Get social profile",
    description:
      "Public profile for a username on a social network: follower/subscriber counts, bio, verification, links and more. " +
      "Use this for questions like 'how many followers does X have'. 1 credit per success. Example: platform='instagram', username='cristiano'.",
    inputSchema: {
      platform: z.enum(PROFILE_PLATFORMS).describe("Social network."),
      username: z.string().describe("Handle/username without the @ (for YouTube a channel handle or id; for Reddit the subreddit or user)."),
      type: z.enum(["company", "person"]).optional().describe("LinkedIn only: company page or person profile."),
      ...freshArg,
      ...cacheArg,
    },
  },
  async (a) => result(await call("/profile", a)),
);

server.registerTool(
  "get_profiles",
  {
    title: "Get many social profiles (bulk)",
    description:
      "Read up to 25 public profiles on one network in a single call. Prefer this over calling get_profile in a loop when you have several handles on the same platform (for example to compare follower counts). " +
      "Charged 1 credit per profile returned; handles that do not exist and source errors are free. If the balance runs out partway through, the call stops and 'stopped_reason' is set (still a normal result, not an error). " +
      "Each item in 'results' has a status of ok, not_found or error; an ok item carries the full profile fields. Example: platform='instagram', usernames=['cristiano','leomessi','nike'].",
    inputSchema: {
      platform: z.enum(BULK_PLATFORMS).describe("Social network. Every handle in the call uses this platform."),
      usernames: z.array(z.string()).min(1).max(25).describe("1 to 25 handles without the @. Duplicates are removed."),
      ...freshArg,
      ...cacheArg,
    },
  },
  async (a) => {
    const body = { platform: a.platform, usernames: a.usernames };
    if (a.fresh) body.fresh = 1;
    if (a.cache_max_age) body.cache_max_age = a.cache_max_age;
    return result(await callPost("/profiles", body));
  },
);

server.registerTool(
  "get_post",
  {
    title: "Get post",
    description: "Public data for a single post/video by its URL: counts (likes, comments, views), caption, author, media. 1 credit per success. Example: platform='tiktok', url='https://www.tiktok.com/@user/video/123'.",
    inputSchema: {
      platform: z.enum(POST_PLATFORMS).describe("Social network (LinkedIn not supported for posts)."),
      url: z.string().describe("Full URL of the post/video."),
      ...freshArg,
      ...cacheArg,
    },
  },
  async (a) => result(await call("/post", a)),
);

server.registerTool(
  "list_profile_posts",
  {
    title: "List profile posts",
    description: "Recent posts/videos for a profile, newest first. Paginate with cursor. 1 credit per success. Example: platform='instagram', username='nasa', limit=10.",
    inputSchema: {
      platform: z.enum(PROFILE_POSTS_PLATFORMS).describe("Social network."),
      username: z.string().describe("Handle/username without the @."),
      limit: z.number().int().min(1).max(50).optional().describe("How many posts to return (1-50, default 10)."),
      cursor: z.string().optional().describe("Pagination cursor from a previous response."),
      ...freshArg,
      ...cacheArg,
    },
  },
  async (a) => result(await call("/profile-posts", a)),
);

server.registerTool(
  "list_post_comments",
  {
    title: "List post comments",
    description: "Comments on a post/video by its URL. Paginate with cursor. 1 credit per success. Example: platform='youtube', url='https://youtu.be/VIDEO_ID'.",
    inputSchema: {
      platform: z.enum(COMMENTS_PLATFORMS).describe("Social network."),
      url: z.string().describe("Full URL of the post/video."),
      limit: z.number().int().min(1).max(100).optional().describe("How many comments to return (1-100, default 20)."),
      cursor: z.string().optional().describe("Pagination cursor from a previous response."),
      ...freshArg,
      ...cacheArg,
    },
  },
  async (a) => result(await call("/post-comments", a)),
);

server.registerTool(
  "list_followers",
  {
    title: "List followers (TikTok)",
    description: "Followers of a TikTok profile. Paginate with cursor. 1 credit per success. Example: platform='tiktok', username='khaby.lame'.",
    inputSchema: {
      platform: z.enum(["tiktok"]).describe("TikTok only."),
      username: z.string().describe("TikTok handle without the @."),
      cursor: z.string().optional().describe("Pagination cursor from a previous response."),
      ...cacheArg,
    },
  },
  async (a) => result(await call("/followers", a)),
);

server.registerTool(
  "list_following",
  {
    title: "List following (TikTok)",
    description: "Accounts a TikTok profile follows. Paginate with cursor. 1 credit per success. Example: platform='tiktok', username='khaby.lame'.",
    inputSchema: {
      platform: z.enum(["tiktok"]).describe("TikTok only."),
      username: z.string().describe("TikTok handle without the @."),
      cursor: z.string().optional().describe("Pagination cursor from a previous response."),
      ...cacheArg,
    },
  },
  async (a) => result(await call("/following", a)),
);

server.registerTool(
  "search",
  {
    title: "Search",
    description: "Search a network for users or videos by query. type='users' covers TikTok, Instagram, Threads. type='videos' covers TikTok, YouTube, X, Reddit. Paginate with cursor. 1 credit per success. Example: platform='tiktok', query='coffee', type='users'.",
    inputSchema: {
      platform: z.enum(SEARCH_PLATFORMS).describe("Social network."),
      query: z.string().describe("Search text."),
      type: z.enum(["users", "videos"]).optional().describe("What to search for."),
      cursor: z.string().optional().describe("Pagination cursor from a previous response."),
    },
  },
  async (a) => result(await call("/search", a)),
);

server.registerTool(
  "transcribe_post",
  {
    title: "Transcribe post",
    description: "Transcript/captions of a video post by its URL. 1 credit per success. Example: platform='youtube', url='https://youtu.be/VIDEO_ID'.",
    inputSchema: {
      platform: z.enum(TRANSCRIPT_PLATFORMS).describe("Social network."),
      url: z.string().describe("Full URL of the video."),
    },
  },
  async (a) => result(await call("/post-transcript", a)),
);

server.registerTool(
  "get_demographics",
  {
    title: "Get demographics (TikTok)",
    description: "Audience demographics for a TikTok profile (where available). 1 credit per success. Example: platform='tiktok', username='charlidamelio'.",
    inputSchema: {
      platform: z.enum(["tiktok"]).describe("TikTok only."),
      username: z.string().describe("TikTok handle without the @."),
    },
  },
  async (a) => result(await call("/demographics", a)),
);

server.registerTool(
  "find_emails",
  {
    title: "Find public emails",
    description: "Public contact email(s) listed on a profile, where the network exposes them. 2 credits per success. Example: platform='instagram', username='nike'.",
    inputSchema: {
      platform: z.enum(EMAILS_PLATFORMS).describe("Social network."),
      username: z.string().describe("Handle/username without the @."),
    },
  },
  async (a) => result(await call("/emails", a)),
);

server.registerTool(
  "search_ads",
  {
    title: "Search ads library",
    description: "Search the public ad library of a platform by advertiser/keyword. Paginate with cursor. 1 credit per success. Example: platform='facebook', query='Nike', country='US'.",
    inputSchema: {
      platform: z.enum(ADS_PLATFORMS).describe("Ad platform."),
      query: z.string().describe("Advertiser name or keyword."),
      country: z.string().optional().describe("ISO country code to filter by (e.g. US, BR)."),
      cursor: z.string().optional().describe("Pagination cursor from a previous response."),
    },
  },
  async (a) => result(await call("/ads-search", a)),
);

server.registerTool(
  "check_api_key",
  {
    title: "Check API key",
    description: "Verify the configured SocialLens API key and see remaining credits. Costs nothing. Example: call with no arguments.",
    inputSchema: {},
  },
  async () => result(await call("/ping", {})),
);

// ---- boot ------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("sociallens-mcp " + VERSION + " ready (stdio). API base: " + API_BASE + (API_KEY ? "" : " [no SOCIALLENS_API_KEY set]"));
}

main().catch((e) => {
  console.error("sociallens-mcp fatal:", e);
  process.exit(1);
});
