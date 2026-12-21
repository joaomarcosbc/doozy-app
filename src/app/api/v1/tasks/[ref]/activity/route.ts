import { apiRoute } from "@/server/api/next";

export const { GET } = apiRoute("/tasks/{ref}/activity");
