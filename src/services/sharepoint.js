import { ConfidentialClientApplication } from "@azure/msal-node";
import { randomUUID } from "node:crypto";
import path from "node:path";

const msalClient = new ConfidentialClientApplication({
  auth: {
    clientId: process.env.AZURE_API_CLIENT_ID,
    authority: `https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}`,
    clientSecret: process.env.AZURE_CLIENT_SECRET,
  },
});

const GRAPH_URL = "https://graph.microsoft.com/v1.0";

async function getGraphToken() {
  const result = await msalClient.acquireTokenByClientCredential({
    scopes: ["https://graph.microsoft.com/.default"],
  });

  if (!result?.accessToken) {
    throw new Error("Could not acquire Microsoft Graph access token.");
  }

  return result.accessToken;
}

async function graphRequest(url, options = {}) {
  const token = await getGraphToken();

  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...options.headers,
    },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Microsoft Graph error (${response.status}): ${error}`);
  }

  if (response.status === 204) return null;

  return response.json();
}

// Get an existing ticket folder or create it.
async function getTicketFolder(ticketNumber) {
  const driveId = process.env.SHAREPOINT_DRIVE_ID;
  const rootFolderId = process.env.SHAREPOINT_ROOT_FOLDER_ID;

  const folderName = ticketNumber.replace(/[^a-zA-Z0-9_-]/g, "_");

  const folderUrl = `${GRAPH_URL}/drives/${driveId}/items/${rootFolderId}:/${encodeURIComponent(folderName)}`;

  try {
    return await graphRequest(folderUrl);
  } catch (error) {
    if (!error.message.includes("(404)")) {
      throw error;
    }
  }

  return graphRequest(`${GRAPH_URL}/drives/${driveId}/items/${rootFolderId}/children`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: folderName,
      folder: {},
      "@microsoft.graph.conflictBehavior": "fail",
    }),
  });
}

// Upload a file to the ticket folder.
export async function uploadToSharePoint(file, ticketNumber) {
  const driveId = process.env.SHAREPOINT_DRIVE_ID;

  const folder = await getTicketFolder(ticketNumber);

  const extension = path.extname(file.originalname).toLowerCase();

  // Generate a unique name to prevent overwriting files.
  const storageName = `${randomUUID()}${extension}`;

  const uploadUrl = `${GRAPH_URL}/drives/${driveId}/items/${folder.id}:/${encodeURIComponent(storageName)}:/content`;

  const uploaded = await graphRequest(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": file.mimetype || "application/octet-stream",
    },
    body: file.buffer,
  });

  return {
    originalName: file.originalname,
    storageName,
    driveItemId: uploaded.id,
    driveId,
    webUrl: uploaded.webUrl,
    mimeType: file.mimetype,
    size: uploaded.size,
  };
}

// Delete a file from the ticket folder.
export async function deleteSharePointFile(attachment) {
  if (!attachment?.driveId || !attachment?.driveItemId) return;

  const token = await getGraphToken();

  const response = await fetch(
    `${GRAPH_URL}/drives/${attachment.driveId}/items/${attachment.driveItemId}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );

  if (!response.ok && response.status !== 404) {
    const error = await response.text();
    throw new Error(`Could not delete SharePoint file (${response.status}): ${error}`);
  }
}

//get sharepoint files
export async function getSharepointFile(attachment) {
  return graphRequest(
    `https://graph.microsoft.com/v1.0/drives/${attachment.driveId}/items/${attachment.driveItemId}/content`,
    {
      method: "GET",
    },
  );
}

export async function downloadSharePointFile(attachment) {
  const token = await getGraphToken();

  const response = await fetch(
    `https://graph.microsoft.com/v1.0/drives/${attachment.driveId}/items/${attachment.driveItemId}/content`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );

  if (!response.ok) {
    throw new Error(`SharePoint download failed (${response.status}): ${await response.text()}`);
  }

  return response;
}
