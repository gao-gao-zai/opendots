// SPDX-License-Identifier: GPL-3.0-or-later
import { Suspense, type ComponentProps } from "react";
import { lazyView } from "../../components/lazyView.tsx";
import { Loading } from "../../components/ui.tsx";
import type { WatchManager } from "./WatchPanel.tsx";
type Props = ComponentProps<typeof WatchManager>;
const Manager = lazyView<Props>(() => import("./WatchPanel.tsx").then(module => module.WatchManager));
export function LazyWatchManager(props: Props) { return <Suspense fallback={<Loading />}><Manager {...props} /></Suspense>; }
