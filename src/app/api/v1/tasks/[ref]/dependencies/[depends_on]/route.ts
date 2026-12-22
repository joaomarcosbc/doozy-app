import { apiRoute } from "@/server/api/next";

export const { DELETE } = apiRoute("/tasks/{ref}/dependencies/{depends_on}");
