import { apiRoute } from "@/server/api/next";

export const { POST } = apiRoute("/projects/{key}/suggestions/next-task");
