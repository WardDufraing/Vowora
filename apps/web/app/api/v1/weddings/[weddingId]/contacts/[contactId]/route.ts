import { contactRequest } from "../../../../../../../lib/contact-service";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ weddingId: string; contactId: string }> },
) {
  return contactRequest(request, await context.params, "read");
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ weddingId: string; contactId: string }> },
) {
  return contactRequest(request, await context.params, "update");
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ weddingId: string; contactId: string }> },
) {
  return contactRequest(request, await context.params, "archive");
}
