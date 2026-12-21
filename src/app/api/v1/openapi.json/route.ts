import { openApiDocument } from "@/server/api/openapi";

/** The API's OpenAPI document (PRD 5.6). Public: it describes the API, not João's data. */
export function GET() {
  return Response.json(openApiDocument());
}
