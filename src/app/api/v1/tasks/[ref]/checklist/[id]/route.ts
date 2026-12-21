import { apiRoute } from "@/server/api/next";

export const { DELETE, PATCH } = apiRoute("/tasks/{ref}/checklist/{id}");
