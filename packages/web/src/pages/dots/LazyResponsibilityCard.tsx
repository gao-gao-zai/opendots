// SPDX-License-Identifier: GPL-3.0-or-later
import { Suspense, type ComponentProps } from "react";
import { lazyView, LoadFailure } from "../../components/lazyView.tsx";
import { Loading } from "../../components/ui.tsx";
import type { ResponsibilityCard } from "./ResponsibilityCard.tsx";
type Props = ComponentProps<typeof ResponsibilityCard>;
const Card = lazyView<Props>(() => import("./ResponsibilityCard.tsx").then(module => module.ResponsibilityCard),
  ({ onClose }) => <LoadFailure close={onClose} />);
export function LazyResponsibilityCard(props: Props) { return <Suspense fallback={<Loading />}><Card {...props} /></Suspense>; }
