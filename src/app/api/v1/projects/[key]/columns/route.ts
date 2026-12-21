import { apiRoute } from "@/server/api/next";

export const { GET, POST } = apiRoute("/projects/{key}/columns");
