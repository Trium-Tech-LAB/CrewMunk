import { parentPort, workerData } from "node:worker_threads";
import { classifyR0Documentation } from "@crewmunk/git-integration";

const { dir, base, head, paths } = workerData;
parentPort?.postMessage(classifyR0Documentation(dir, base, head, paths));
