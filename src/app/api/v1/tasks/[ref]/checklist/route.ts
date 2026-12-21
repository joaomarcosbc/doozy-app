import { apiRoute } from "@/server/api/next";

export const { GET, POST } = apiRoute("/tasks/{ref}/checklist");
