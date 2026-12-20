// SPDX-License-Identifier: GPL-3.0-or-later
import { Suspense, type ComponentProps } from "react";
import { lazyView, LoadFailure } from "../../components/lazyView.tsx";
import { Loading } from "../../components/ui.tsx";
import type { GoalAction } from "./GoalAction.tsx";

type Props = ComponentProps<typeof GoalAction>;
const Action = lazyView<Props>(() => import("./GoalAction.tsx").then(m => m.GoalAction),
  ({ close }) => <LoadFailure close={close} />);

// 两个会话入口共用一个懒加载组件，等待时保留各自输入框和草稿。
export function LazyGoalAction(props: Props) {
  return <Suspense fallback={<Loading />}><Action {...props} /></Suspense>;
}
