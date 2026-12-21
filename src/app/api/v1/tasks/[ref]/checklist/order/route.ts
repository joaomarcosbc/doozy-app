import { apiRoute } from "@/server/api/next";

export const { PUT } = apiRoute("/tasks/{ref}/checklist/order");
