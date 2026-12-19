// SPDX-License-Identifier: GPL-3.0-or-later
import { windowsMxcBrokerMain } from "./windows-mxc-broker.ts";
process.exitCode = await windowsMxcBrokerMain(process.argv.slice(2));
