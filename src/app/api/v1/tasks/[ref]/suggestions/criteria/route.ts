import { apiRoute } from "@/server/api/next";

export const { POST } = apiRoute("/tasks/{ref}/suggestions/criteria");
