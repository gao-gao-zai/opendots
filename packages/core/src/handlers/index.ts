// SPDX-License-Identifier: GPL-3.0-or-later
import type { HandlerMap } from "../decide.ts";
import { CommandRejected } from "@opendots/contracts";

const notYet = () => {
  throw new CommandRejected("internal", "not implemented");
};

export const HANDLERS = new Proxy({}, { get: () => notYet }) as HandlerMap;
