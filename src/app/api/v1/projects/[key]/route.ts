import { apiRoute } from "@/server/api/next";

export const { GET, PATCH } = apiRoute("/projects/{key}");
