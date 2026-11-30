import { Router } from "express";
import path from "node:path";
import fs from "node:fs";
import Ticket from "../models/Ticket.js";
import { requireSupport } from "../middleware/auth.js";
import { notifySupportTeam, notifyTicketParticipants } from "../services/notificationService.js";
import { dynamicUpload } from "../utils/dynamicUpload.js";
import {
  uploadToSharePoint,
  deleteSharePointFile,
  downloadSharePointFile,
} from "../services/sharepoint.js";
import { Readable } from "node:stream";
const router = Router();

const fileMeta = (files) =>
  files.map((f) => ({
    originalName: path.basename(f.originalname),
    storageName: f.filename,
    mimeType: f.mimetype,
    size: f.size,
  }));

const canRead = (t, u) =>
  u.roles?.includes("Support.Agent") ||
  u.groups?.includes(process.env.IT_SUPPORT_GROUP_ID) ||
  t.requesterId === u.id ||
  t.assigneeId === u.id;

router.get("/", async (req, res, next) => {
  try {
    const support =
      req.user.roles.includes("Support.Agent") ||
      req.user.groups.includes(process.env.IT_SUPPORT_GROUP_ID);

    const filter = support ? {} : { requesterId: req.user.id };
    if (req.query.mine === "true") filter.requesterId = req.user.id;
    if (req.query.assigned === "true") {
      if (!support)
        return res.status(403).json({ message: "Only support staff can view assigned tickets." });
      filter.assigneeId = req.user.id;
    }
    if (req.query.status) filter.status = req.query.status;
    const items = await Ticket.find(filter).sort({ updatedAt: -1 }); //.select("-messages");
    res.json(items);
  } catch (e) {
    next(e);
  }
});

router.get("/metrics", requireSupport, async (_req, res, next) => {
  try {
    const [total, open, inProgress, resolved, closed, avg] = await Promise.all([
      Ticket.countDocuments(),
      Ticket.countDocuments({ status: "Open" }),
      Ticket.countDocuments({ status: "In progress" }),
      Ticket.countDocuments({ status: "Resolved" }),
      Ticket.countDocuments({ status: "Closed" }),
      Ticket.aggregate([
        {
          $match: {
            closedAt: { $ne: null },
          },
        },
        {
          $project: {
            createdAt: {
              $convert: { input: "$createdAt", to: "date", onError: null, onNull: null },
            },
            closedAt: {
              $convert: { input: "$closedAt", to: "date", onError: null, onNull: null },
            },
          },
        },
        { $match: { createdAt: { $ne: null }, closedAt: { $ne: null } } },
        { $project: { duration: { $subtract: ["$closedAt", "$createdAt"] } } },
        { $group: { _id: null, avgMs: { $avg: "$duration" } } },
      ]),
    ]);
    res.json({
      total,
      open,
      inProgress,
      resolved,
      closed,
      averageCloseTimeMs: avg[0]?.avgMs ?? null,
    });
  } catch (e) {
    next(e);
  }
});

router.post("/", dynamicUpload, async (req, res, next) => {
  let ticket;
  const uploadedAttachments = [];

  try {
    const { subject, description, department, category, priority } = req.body;
    const files = req.files || [];

    if (!subject?.trim() || !description?.trim())
      return res.status(400).json({ message: "Subject and description are required." });

    const t = await Ticket.create({
      subject: subject.trim(),
      description: description.trim(),
      department,
      category,
      priority,
      requesterId: req.user.id,
      requesterName: req.user.name,
      requesterEmail: req.user.email,
      messages: [
        {
          authorId: req.user.id,
          authorName: req.user.name || req.user.email,
          authorEmail: req.user.email,
          body: description.trim(),
          attachments: [],
        },
      ],
    });

    for (const file of files) {
      const attachment = await uploadToSharePoint(file, t.ticketNumber);

      uploadedAttachments.push(attachment);
    }
    t.messages[0].attachments = uploadedAttachments;
    await t.save();

    notifySupportTeam({
      excludeUserId: req.user.id,
      type: "ticket_created",
      emailEvent: "ticket_created",
      title: "New ticket created",
      message: `${t.requesterName || "A user"} created a ticket: ${t.subject}`,
      ticketId: t._id,
      ticket: t,
    });

    res.status(201).json(t);
  } catch (e) {
    for (const attachment of uploadedAttachments) {
      try {
        await deleteSharePointFile(attachment);
      } catch (cleanupError) {
        console.error("SharePoint attachment cleanup failed:", cleanupError);
      }
    }

    // Remove the incomplete ticket if it was already created.
    if (ticket?._id) {
      try {
        await Ticket.findByIdAndDelete(ticket._id);
      } catch (deleteError) {
        console.error("Incomplete ticket cleanup failed:", deleteError);
      }
    }

    next(e);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const t = await Ticket.findById(req.params.id);

    if (!t) return res.status(404).json({ message: "Ticket not found." });
    if (!canRead(t, req.user)) return res.status(403).json({ message: "Not permitted." });

    res.json(t);
  } catch (e) {
    next(e);
  }
});

router.post("/:id/messages", dynamicUpload, async (req, res, next) => {
  try {
    const t = await Ticket.findById(req.params.id);
    if (!t) return res.status(404).json({ message: "Ticket not found." });
    if (!canRead(t, req.user)) return res.status(403).json({ message: "Not permitted." });

    const body = String(req.body.body || "").trim();
    const files = req.files || [];

    if (!body && !files.length)
      return res.status(400).json({ message: "Message or attachment required." });

    if (t.status === "Closed")
      return res.status(409).json({ message: "Closed tickets cannot receive replies." });

    const internal = req.body.isInternalNote === "true";
    const isSupport =
      req.user.roles?.includes("Support.Agent") ||
      req.user.groups?.includes(process.env.IT_SUPPORT_GROUP_ID?.trim());

    if (internal && !isSupport) {
      return res.status(403).json({
        message: "Only support staff can add internal notes.",
      });
    }

    const attachments = await Promise.all(
      files.map((file) => uploadToSharePoint(file, t.ticketNumber)),
    );

    t.messages.push({
      authorId: req.user.id,
      authorName: req.user.name || req.user.email,
      authorEmail: req.user.email,
      body,
      isInternalNote: internal,
      attachments,
    });

    if (!t.firstResponseAt && req.user.id !== t.requesterId) t.firstResponseAt = new Date();
    if (t.status === "Open" && req.user.id !== t.requesterId) {
      t.status = "In progress";
      t.assigneeId = req.user.id;
      t.assigneeName = req.user.name;
    }
    await t.save();

    if (internal) {
      // Internal notes go only to IT Support members.
      // The note body is deliberately not included in the notification email.
      notifySupportTeam({
        excludeUserId: req.user.id,
        type: "new_message",
        emailEvent: "internalNote",
        title: "New internal note",
        message: `An internal note was added to: ${t.subject}`,
        ticketId: t._id,
      });
    } else {
      notifyTicketParticipants({
        ticket: t,
        excludeUserId: req.user.id,
        type: "new_message",
        emailEvent: "new_message",
        title: "New ticket message",
        message: `${req.user.name || req.user.email} replied to: ${t.subject}`,
        ticketId: t._id,
      });

      // Notify support when the requester replies to an
      // unassigned ticket.
      if (!t.assigneeId && req.user.id === t.requesterId) {
        notifySupportTeam({
          excludeUserId: req.user.id,
          type: "new_message",
          emailEvent: "new_message",
          title: "New ticket message",
          message: `A new reply was added to: ${t.subject}`,
          ticketId: t._id,
          ticket: t,
        });
      }
    }

    res.status(201).json(t);
  } catch (e) {
    next(e);
  }
});

router.patch("/:id/claim", requireSupport, async (req, res, next) => {
  try {
    const t = await Ticket.findById(req.params.id);
    if (!t) return res.status(404).json({ message: "Ticket not found." });
    if (t.assigneeId && t.assigneeId !== req.user.id)
      return res.status(409).json({ message: "Ticket is already assigned to another agent." });
    t.assigneeId = req.user.id;
    t.assigneeName = req.user.name || req.user.email;
    t.status = "In progress";
    await t.save();
    res.json(t);
  } catch (e) {
    next(e);
  }
});

// A ticket may be closed by its creator or an authorized support agent.
router.patch("/:id/close", async (req, res, next) => {
  try {
    const t = await Ticket.findById(req.params.id);
    if (!t) return res.status(404).json({ message: "Ticket not found." });

    const allowedGroup = (process.env.IT_SUPPORT_GROUP_ID || "").trim();
    const isSupport = Boolean(
      req.user?.roles?.includes("Support.Agent") ||
      (allowedGroup && req.user?.groups?.includes(allowedGroup)),
    );
    const isCreator = Boolean(t.requesterId && req.user?.id && t.requesterId === req.user.id);

    if (!isCreator && !isSupport)
      return res
        .status(403)
        .json({ message: "Only the ticket creator or MIS support staff can close this ticket." });

    const wasAlreadyClosed = t.status === "Closed";

    if (!wasAlreadyClosed) {
      t.status = "Closed";
      t.closedAt = new Date();
      await t.save();

      notifyTicketParticipants({
        ticket: t,
        excludeUserId: req.user.id,
        type: "ticket_closed",
        emailEvent: "ticket_closed",
        title: "Ticket closed",
        message: `Ticket "${t.subject}" has been closed.`,
        ticketId: t._id,
      });
    }

    return res.json(t);
  } catch (e) {
    next(e);
  }
});

router.patch("/:id/status", requireSupport, async (req, res, next) => {
  try {
    const { status, priority } = req.body;
    const t = await Ticket.findById(req.params.id);

    if (!t) return res.status(404).json({ message: "Ticket not found." });
    if (status && !["Open", "In progress", "Pending", "Resolved", "Closed"].includes(status))
      return res.status(400).json({ message: "Invalid status." });

    const previousStatus = t.status;

    if (status) {
      t.status = status;
      if (status === "Resolved") t.resolvedAt = new Date();
      if (status === "Closed") t.closedAt = new Date();
    }

    if (priority && ["Low", "Medium", "High", "Urgent"].includes(priority)) t.priority = priority;
    await t.save();

    if (status === "Closed" && previousStatus !== "Closed") {
      notifyTicketParticipants({
        ticket: t,
        excludeUserId: req.user.id,
        type: "ticket_closed",
        title: "Ticket closed",
        message: `Ticket "${t.subject}" has been closed.`,
        ticketId: t._id,
      });
    }
    res.json(t);
  } catch (e) {
    next(e);
  }
});

router.get("/:id/attachments/:storageName", async (req, res, next) => {
  try {
    const ticket = await Ticket.findById(req.params.id);

    if (!ticket) {
      return res.status(404).json({ message: "Ticket not found." });
    }

    if (!canRead(ticket, req.user)) return res.status(403).json({ message: "Not permitted." });

    const message = ticket.messages.find((m) =>
      m.attachments.some((a) => a.storageName === req.params.storageName),
    );

    if (!message) {
      return res.status(404).json({ message: "Attachment not found." });
    }

    const attachment = message.attachments.find((a) => a.storageName === req.params.storageName);

    const fileResponse = await downloadSharePointFile(attachment);

    res.setHeader("Content-Type", attachment.mimeType || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `inline; filename*=UTF-8''${encodeURIComponent(attachment.originalName)}`,
    );
    res.setHeader("Cache-Control", "private, no-store");

    Readable.fromWeb(fileResponse.body).pipe(res);
  } catch (error) {
    next(error);
  }
});

export default router;
