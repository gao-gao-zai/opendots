// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页（m1-spec 8）：选哪个 Dot 在左边的侧栏里（components/Sidebar.tsx），这里只放选中的那个 Dot 的对话；
// 新建 Dot、创建总 Dot 的表单；还没有 Dot 时的空状态。
// 里程碑 2（m2-spec 8.2）：总 Dot 排最前，还没有时给"创建总 Dot"；按总 Dot 的建议新建 Dot。
import { useEffect, useState } from "react";
import { ChatDotCreationContext, type ChatDotCreation } from "./ChatDotCreation.ts";
import type { DotListItem } from "@opendots/contracts";
import { useDots } from "../../api/queries.ts";
import { ButtonLink } from "../../components/Button.tsx";
import { EmptyState, ListLayout } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links, navigate } from "../../lib/router.ts";
import type { Route } from "../../lib/router.ts";
import { DotForm } from "./DotForm.tsx";
import { DotView } from "./DotView.tsx";

/** 总 Dot 排最前（m2-spec 8.2），其余照服务端给的顺序（创建先后，和里程碑 1 一样；默认选中的也还是最早建的那个）。 */
export function sortDots(list: readonly DotListItem[]): DotListItem[] {
  return [...list].sort((a, b) => Number(b.role === "chief") - Number(a.role === "chief"));
}

export function DotsPage({ route }: { route: Extract<Route, { page: "dots" }> }) {
  const dots = useDots();
  const [intent, setIntent] = useState<ChatDotCreation | null>(null);
  const plainCreate = route.creating && !route.create;
  useEffect(() => { if (!plainCreate) setIntent(null); }, [plainCreate]);
  const chat = plainCreate ? intent : null;
  const items = sortDots(dots.data?.items ?? []);
  const first = items[0];
  const selectedId = route.creating ? null : (route.dotId ?? first?.id ?? null);
  const chief = route.create?.role === "chief";
  if (route.creating) {
    return (
      <ListLayout title={chief ? "创建总 Dot" : route.create?.proposal ? "按总 Dot 的建议新建 Dot" : route.create?.template ? "创建电脑助手" : "新建 Dot"}>
        <DotForm
          key={`${route.create?.role ?? ""}:${route.create?.proposal ?? ""}:${route.create?.template ?? ""}`}
          create={route.create}
          chat={chat}
          onDone={(id) => {
            chat?.complete?.();
            navigate(id ? links.dot(id) : links.dots());
          }}
        />
      </ListLayout>
    );
  }
  if (selectedId) return <ChatDotCreationContext.Provider value={request => {
    setIntent(request);
    navigate(links.newDot());
  }}>
    <DotView key={selectedId} dotId={selectedId} sessionId={route.sessionId} activityReply={route.activityReply} />
  </ChatDotCreationContext.Provider>;
  const hasChief = items.some((d) => d.role === "chief");
  return (
    <ListLayout>
      {dots.isPending ? (
        <Loading />
      ) : dots.error ? (
        <ErrorBox error={dots.error} />
      ) : (
        <EmptyState
          icon="message"
          title="还没有 Dot"
          action={
            <>
              <ButtonLink variant="primary" icon="plus" href={links.newDot()}>
                新建 Dot
              </ButtonLink>
              <ButtonLink href={links.newDot({ template: "computer-assistant" })}>创建电脑助手</ButtonLink>
              {!hasChief && (
                <ButtonLink href={links.newDot({ role: "chief" })} title="总 Dot 把你交代的事分给各个专业 Dot。只能有一个">
                  创建总 Dot
                </ButtonLink>
              )}
            </>
          }
        >
          还没有 Dot。点左上角的"新建"建一个，或者先创建总 Dot。{!hasChief && "还没有总 Dot，建的时候可以顺便设日花费上限。"}
        </EmptyState>
      )}
    </ListLayout>
  );
}
