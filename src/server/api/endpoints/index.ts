import type { Endpoint } from "../endpoint";
import { aiEndpoints } from "./ai";
import { miscEndpoints } from "./misc";
import { projectEndpoints } from "./projects";
import { taskEndpoints } from "./tasks";

/** Every operation of /api/v1. Route files, the test router and the OpenAPI document read this. */
export const ENDPOINTS: Endpoint[] = [
  ...miscEndpoints,
  ...projectEndpoints,
  ...taskEndpoints,
  ...aiEndpoints,
];
