// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ActivityItem } from "@opendots/contracts";
import { ActivityRows } from "./ActivityView.tsx";
import { hrefFor, links, parseHash, type ActivityReplyTarget } from "../../lib/router.ts";

const row: ActivityItem = { kind: "order", id: "wo:1/a", dotId: "dot:1/a", title: "<script>不会执行</script>",
  bucket: "done", status: "completed", updatedAt: "2027-01-01T12:00:00Z", next: "重新核对后查看",
  orderId: "wo:1/a", revision: 2, match: "dialogue", snippet: "本人问答 <b>仅文本</b>" };

describe("activity row presentation", () => {
  it("escapes scalar snippets and exposes revalidation instead of cached approval or continuation", () => {
    const html = renderToStaticMarkup(createElement(ActivityRows, { items: [row], disconnected: false, onOpen: () => {} }));
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;b&gt;仅文本&lt;/b&gt;");
    expect(html).toContain("本人问答匹配");
    expect(html).toContain("重新核实并查看");
    expect(html).toContain("第 2 版");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain(">批准</button>");
    expect(html).not.toContain(">继续聊</button>");
  });

  it("makes every cached result read-only while disconnected", () => {
    const html = renderToStaticMarkup(createElement(ActivityRows, { items: [row], disconnected: true, onOpen: () => {} }));
    expect(html).toContain("连接恢复后重新核实");
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(html).toContain("不会执行");
  });

  it("renders both Dots when their dialogue ids are equal", () => {
    const html = renderToStaticMarkup(createElement(ActivityRows, { items: [
      { ...row, kind: "dialogue", dotId: "dot-a", title: "问答 A" },
      { ...row, kind: "dialogue", dotId: "dot-b", title: "问答 B" },
    ], disconnected: false, onOpen: () => {} }));
    expect(html).toContain("问答 A");
    expect(html).toContain("问答 B");
    expect(html.match(/class="activity-row"/g)).toHaveLength(2);
  });
});

describe("activity and continuation routes", () => {
  it("round-trips all-visible, scoped and original Inbox links", () => {
    expect(parseHash(links.activity())).toEqual({ page: "activity" });
    expect(parseHash(links.activity("dot:甲/a"))).toEqual({ page: "activity", dotId: "dot:甲/a" });
    expect(parseHash(links.inbox())).toEqual({ page: "inbox" });
    expect(hrefFor({ page: "activity", dotId: "dot:甲/a" })).toBe(links.activity("dot:甲/a"));
  });

  it("retains owner, kind, encoded identities and revision in a latest-session continuation locator", () => {
    for (const kind of ["order", "request", "dialogue", "schedule"] as const) {
      const target: ActivityReplyTarget = { dotId: "dot:甲/a", kind, id: "对象 &?/#", orderId: "wo:1/a", revision: 8 };
      const route = parseHash(links.activityReply(target));
      expect(route).toEqual({ page: "dots", dotId: target.dotId, sessionId: null, creating: false, activityReply: target });
      expect(parseHash(hrefFor(route))).toEqual(route);
    }
  });

  it("rejects partial, unknown-kind and unsafe-revision locators, including historical-session injection", () => {
    const valid = "activityKind=order&activity=wo_1&replyOrder=wo_1&replyRevision=2";
    for (const query of [valid.replace("order", "unknown"), valid.replace("&activity=wo_1", ""),
      valid.replace("&replyOrder=wo_1", ""), ...["0", "-1", "1.5", "9007199254740992", "NaN"].map(revision => valid.replace("replyRevision=2", "replyRevision=" + revision))]) {
      expect(parseHash("#/dots/dot_1?" + query)).not.toHaveProperty("activityReply");
    }
    expect(parseHash("#/dots/dot_1/sessions/history?" + valid)).not.toHaveProperty("activityReply");
    expect(parseHash("#/dots/new?" + valid)).not.toHaveProperty("activityReply");
  });
});
