const express = require("express");
const path = require("path");
const multer = require("multer");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 8080;

// ============================================================
// Environment Variables
// ============================================================

const ZOHO_ACCOUNTS_URL =
  process.env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.com";

const ZOHO_RECRUIT_API_URL =
  process.env.ZOHO_RECRUIT_API_URL ||
  "https://www.zohoapis.com/recruit/v2";

const ZOHO_CLIENT_ID = process.env.ZOHO_CLIENT_ID;
const ZOHO_CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET;
const ZOHO_REFRESH_TOKEN = process.env.ZOHO_REFRESH_TOKEN;

const ZOHO_ORG_ID =
  process.env.ZOHO_ORG_ID || "907042345";

// ============================================================
// Startup Configuration Check
// ============================================================

if (!ZOHO_CLIENT_ID || !ZOHO_CLIENT_SECRET || !ZOHO_REFRESH_TOKEN) {
  console.warn(
    "Warning: Zoho OAuth environment variables are not fully configured."
  );
}

// ============================================================
// Middleware
// ============================================================

app.use(express.json({ limit: "1mb" }));

app.use(express.static(path.join(__dirname, "public")));

// ============================================================
// File Upload Configuration
// ============================================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024
  },
  fileFilter: (req, file, callback) => {
    const extension = path.extname(file.originalname || "").toLowerCase();
    const allowedExtensions = new Set([".pdf", ".doc", ".docx"]);
    const allowedMimeTypes = new Set([
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/octet-stream"
    ]);

    if (
      !allowedExtensions.has(extension) ||
      !allowedMimeTypes.has(file.mimetype)
    ) {
      return callback(new Error("CV must be a PDF, DOC, or DOCX file."));
    }

    callback(null, true);
  }
});

// Short-lived tickets restrict CV uploads to the candidate created by
// this application flow. Tickets are kept in memory and expire after 10 min.
const cvUploadTickets = new Map();

function issueCvUploadTicket(candidateId) {
  const now = Date.now();

  for (const [token, ticket] of cvUploadTickets) {
    if (ticket.expiresAt <= now) cvUploadTickets.delete(token);
  }

  const token = crypto.randomBytes(32).toString("hex");
  cvUploadTickets.set(token, {
    candidateId: String(candidateId),
    expiresAt: now + 10 * 60 * 1000
  });

  return token;
}

function requireCvUploadTicket(req, res, next) {
  const token = req.get("X-CV-Upload-Token") || "";
  const ticket = cvUploadTickets.get(token);

  if (
    !ticket ||
    ticket.expiresAt <= Date.now() ||
    ticket.candidateId !== String(req.params.candidateId)
  ) {
    return res.status(403).json({
      success: false,
      error: "CV upload authorization is invalid or expired."
    });
  }

  req.cvUploadToken = token;
  next();
}

// ============================================================
// Zoho OAuth Token Cache
// ============================================================

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;

// ============================================================
// Get Zoho Access Token
// ============================================================

async function getZohoAccessToken() {
  if (
    cachedAccessToken &&
    Date.now() < accessTokenExpiresAt - 60_000
  ) {
    return cachedAccessToken;
  }

  if (
    !ZOHO_CLIENT_ID ||
    !ZOHO_CLIENT_SECRET ||
    !ZOHO_REFRESH_TOKEN
  ) {
    throw new Error(
      "Zoho OAuth environment variables are not configured."
    );
  }

  const tokenUrl = `${ZOHO_ACCOUNTS_URL}/oauth/v2/token`;

  const params = new URLSearchParams({
    refresh_token: ZOHO_REFRESH_TOKEN,
    client_id: ZOHO_CLIENT_ID,
    client_secret: ZOHO_CLIENT_SECRET,
    grant_type: "refresh_token"
  });

  console.log(
    "Requesting Zoho OAuth token from:",
    tokenUrl
  );

  let response;

  try {
    response = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: params.toString()
    });
  } catch (error) {
    console.error(
      "Zoho OAuth network error:",
      error
    );

    throw new Error(
      `Unable to connect to Zoho OAuth endpoint: ${
        error.message || "Network error"
      }`
    );
  }

  const responseText = await response.text();

  console.log(
    "Zoho OAuth HTTP status:",
    response.status
  );

  // Never log OAuth response bodies; they may contain sensitive data.

  if (!response.ok) {
    throw new Error(
      `Zoho OAuth failed with HTTP ${response.status}.`
    );
  }

  let result;

  try {
    result = JSON.parse(responseText);
  } catch (error) {
    throw new Error(
      "Zoho OAuth returned an invalid response format."
    );
  }

  if (!result.access_token) {
    console.error(
      "Zoho OAuth response does not contain access_token."
    );

    throw new Error(
      "Zoho OAuth response did not contain an access token."
    );
  }

  cachedAccessToken = result.access_token;

  accessTokenExpiresAt =
    Date.now() +
    Number(result.expires_in || 3600) * 1000;

  console.log(
    "Zoho OAuth access token successfully obtained."
  );

  return cachedAccessToken;
}

// ============================================================
// Candidate Data Sanitization
// ============================================================

function sanitizeCandidate(input) {
  const allowed = [
    "First_Name",
    "Last_Name",
    "Email",
    "Mobile",
    "City",
    "Country",
    "Current_Employer",
    "Current_Job_Title",
    "LinkedIn__s",
    "Experience_in_Years",
    "Skill_Set",
    "Current_Salary",
    "Expected_Salary",
    "Additional_Info"
  ];

  const candidate = {};

  for (const key of allowed) {
    if (
      input[key] !== undefined &&
      input[key] !== null &&
      input[key] !== ""
    ) {
      candidate[key] = input[key];
    }
  }

  return candidate;
}


// ============================================================
// Zoho Recruit API Helpers
// ============================================================

async function zohoRequest(url, method = "GET", body) {
  const token = await getZohoAccessToken();

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });

  const text = await response.text();
  let result;

  try {
    result = JSON.parse(text);
  } catch {
    result = { raw: text.substring(0, 1000) };
  }

  if (!response.ok) {
    const error = new Error(`Zoho Recruit API returned HTTP ${response.status}`);
    error.status = response.status;
    error.zoho = result;
    throw error;
  }

  return result;
}

async function getActiveJobOpenings() {
  const all = [];
  let page = 1;

  while (page <= 20) {
    const url = new URL(`${ZOHO_RECRUIT_API_URL}/Job_Openings`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "200");

    const result = await zohoRequest(url.toString());
    const records = result?.data || [];

    all.push(...records);

    if (!result?.info?.more_records || records.length === 0) {
      break;
    }

    page++;
  }

  return all
    .filter(job => {
      const status = String(job.Job_Opening_Status || "").trim();
      const title = String(job.Posting_Title || "").trim();

      return status.toLowerCase() === "in-progress"
        && title
        && title.toLowerCase() !== "test"
        && (job.id || job.ID);
    })
    .map(job => ({
      id: String(job.id || job.ID),
      title: String(job.Posting_Title).trim(),
      status: String(job.Job_Opening_Status || ""),
      department: String(job.Department || ""),
      location: String(job.City || job.Location || ""),
      experience: String(job.Experience_Level || "")
    }));
}


// ============================================================
// Health Check
// ============================================================

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "Cloudy AI Career Navigator",
    environment: process.env.NODE_ENV || "development",
    port: PORT,
    zohoOrgId: ZOHO_ORG_ID,
    zohoConfigured: Boolean(
      ZOHO_CLIENT_ID &&
      ZOHO_CLIENT_SECRET &&
      ZOHO_REFRESH_TOKEN
    )
  });
});


// ============================================================
// List Active Job Openings
// ============================================================

app.get("/api/job-openings", async (req, res) => {
  try {
    const jobs = await getActiveJobOpenings();
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, jobs });
  } catch (error) {
    console.error("Job openings retrieval failed:", error.message);
    return res.status(502).json({
      success: false,
      error: "Unable to load current job openings from Zoho Recruit."
    });
  }
});

// ============================================================
// Retrieve live job openings from Zoho Recruit
// ============================================================

app.get("/api/jobs", async (req, res) => {
  try {
    const accessToken = await getZohoAccessToken();
    const records = [];
    let page = 1;
    let moreRecords = true;

    while (moreRecords && page <= 10) {
      const url = new URL(`${ZOHO_RECRUIT_API_URL}/JobOpenings`);
      url.searchParams.set("per_page", "200");
      url.searchParams.set("page", String(page));

      const response = await fetch(url, {
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`,
          Accept: "application/json"
        }
      });
      const responseText = await response.text();
      let result;
      try {
        result = JSON.parse(responseText);
      } catch {
        result = { raw: responseText };
      }

      if (!response.ok || result?.code) {
        console.error("Zoho job openings request failed:", response.status, result);
        return res.status(502).json({
          success: false,
          error: "Unable to retrieve job openings from Zoho Recruit.",
          zoho: result
        });
      }

      records.push(...(Array.isArray(result.data) ? result.data : []));
      moreRecords = Boolean(result.info?.more_records);
      page += 1;
    }

    const closedStatuses = new Set([
      "closed", "filled", "cancelled", "canceled", "inactive", "rejected"
    ]);

    const jobs = records
      .filter(record => {
        const status = String(record.Job_Opening_Status || record.Job_Status || "")
          .trim()
          .toLowerCase();
        const published = record.Publish;
        const explicitlyUnpublished =
          published === false || String(published).toLowerCase() === "false";
        return !explicitlyUnpublished && (!status || !closedStatuses.has(status));
      })
      .map(record => ({
        id: String(record.id || record.Id || ""),
        title: record.Posting_Title || record.Job_Opening_Name || record.Name || "Untitled position",
        department: record.Department || "",
        location: record.City || record.Work_Location || record.Location || "",
        experience: record.Experience_Required || "",
        status: record.Job_Opening_Status || record.Job_Status || ""
      }))
      .filter(job => job.id);

    return res.json({ success: true, jobs });
  } catch (error) {
    console.error("Job openings retrieval error:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Unable to retrieve job openings."
    });
  }
});

// ============================================================
// Retrieve the full description for one Zoho Recruit job
// ============================================================

app.get("/api/jobs/:jobId", async (req, res) => {
  try {
    const jobId = String(req.params.jobId || "");
    if (!/^\\d+$/.test(jobId)) {
      return res.status(400).json({
        success: false,
        error: "A valid Zoho job opening ID is required."
      });
    }

    const accessToken = await getZohoAccessToken();
    const url = new URL(
      `${ZOHO_RECRUIT_API_URL}/JobOpenings/${encodeURIComponent(jobId)}`
    );
    const response = await fetch(url, {
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        Accept: "application/json"
      }
    });
    const responseText = await response.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      result = { raw: responseText };
    }

    if (!response.ok || result?.code) {
      console.error("Zoho job details request failed:", response.status, result);
      return res.status(502).json({
        success: false,
        error: "Unable to retrieve this job description from Zoho Recruit.",
        zoho: result
      });
    }

    const record = result?.data?.[0];
    if (!record) {
      return res.status(404).json({
        success: false,
        error: "The selected job opening was not found."
      });
    }

    return res.json({
      success: true,
      job: {
        id: String(record.id || record.Id || jobId),
        title: record.Posting_Title || record.Job_Opening_Name || record.Name || "",
        description: record.Job_Description || "",
        department: record.Department || "",
        location: record.City || record.Work_Location || record.Location || "",
        experience: record.Experience_Required || "",
        status: record.Job_Opening_Status || record.Job_Status || ""
      }
    });
  } catch (error) {
    console.error("Job description retrieval error:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Unable to retrieve the job description."
    });
  }
});

// ============================================================
// Create Candidate in Zoho Recruit
// ============================================================

app.post("/api/candidates", async (req, res) => {
  let candidateId = null;
  let cvUploadToken = null;

  try {
    const jobOpeningId = String(req.body?.jobOpeningId || "").trim();

    if (!jobOpeningId) {
      return res.status(400).json({
        success: false,
        error: "Please select a valid job opening before submitting."
      });
    }

    // Validate against current active openings; never trust a browser-supplied ID alone.
    const activeJobs = await getActiveJobOpenings();
    const selectedJob = activeJobs.find(job => job.id === jobOpeningId);

    if (!selectedJob) {
      return res.status(400).json({
        success: false,
        error: "This job opening is no longer available. Please reload the current openings."
      });
    }

    const candidate = sanitizeCandidate(req.body);

    console.log("Candidate submission received:", JSON.stringify({
      jobOpeningId,
      jobTitle: selectedJob.title,
      First_Name: candidate.First_Name ? "[provided]" : undefined,
      Last_Name: candidate.Last_Name ? "[provided]" : undefined,
      Email: candidate.Email ? "[provided]" : undefined,
      Mobile: candidate.Mobile ? "[provided]" : undefined
    }));

    if (!candidate.First_Name || !candidate.Last_Name || !candidate.Email) {
      return res.status(400).json({
        success: false,
        error: "First name, last name, and email are required."
      });
    }

    const createResult = await zohoRequest(
      `${ZOHO_RECRUIT_API_URL}/Candidates`,
      "POST",
      { data: [candidate] }
    );

    const record = createResult?.data?.[0];

    if (
      String(record?.status || "").toLowerCase() !== "success" ||
      !record?.details?.id
    ) {
      const duplicate = String(record?.code || "").toUpperCase() === "DUPLICATE_DATA";

      return res.status(duplicate ? 409 : 502).json({
        success: false,
        error: duplicate
          ? "A candidate with these details may already exist in Zoho Recruit. Please contact the recruitment team."
          : "Zoho Recruit did not confirm candidate creation.",
        zohoCode: record?.code || undefined
      });
    }

    candidateId = String(record.details.id);
    cvUploadToken = issueCvUploadTicket(candidateId);

    console.log("Zoho candidate created:", candidateId);

    // Associate the new candidate with the exact selected opening.
    let associationResult;

    try {
      associationResult = await zohoRequest(
        `${ZOHO_RECRUIT_API_URL}/Candidates/actions/associate`,
        "PUT",
        {
          data: [{
            jobids: [jobOpeningId],
            ids: [candidateId],
            comments: "Applied via Cloud 11 Career Navigator"
          }]
        }
      );
    } catch (associationError) {
      console.error("Job association request failed:", associationError.message);

      return res.status(502).json({
        success: false,
        candidateCreated: true,
        candidateId,
        cvUploadToken,
        error: "Your candidate profile was created, but linking it to the selected job failed. Please contact the recruitment team."
      });
    }

    const associationRecord = associationResult?.data?.[0];

    if (
      !associationRecord ||
      String(associationRecord.status || "").toLowerCase() !== "success"
    ) {
      console.error("Zoho job association was not successful:", associationRecord?.code || "unknown");

      return res.status(502).json({
        success: false,
        candidateCreated: true,
        candidateId,
        cvUploadToken,
        error: "Your candidate profile was created, but Zoho Recruit did not confirm the job association."
      });
    }

    console.log("Candidate associated with job opening:", jobOpeningId);

    return res.json({
      success: true,
      candidateId,
      cvUploadToken,
      jobOpeningId,
      jobTitle: selectedJob.title
    });
  } catch (error) {
    console.error("Candidate submission failed:", error.message);

    return res.status(error.status || 500).json({
      success: false,
      ...(candidateId ? {
        candidateCreated: true,
        candidateId,
        ...(cvUploadToken ? { cvUploadToken } : {})
      } : {}),
      error: candidateId
        ? "The candidate was created, but the remaining application steps failed."
        : "Unable to submit the application to Zoho Recruit."
    });
  }
});

// ============================================================
// Upload Candidate CV
// ============================================================

app.post(
  "/api/candidates/:candidateId/cv",
  requireCvUploadTicket,
  upload.single("cv"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "No CV file was uploaded."
        });
      }

      const candidateId = String(req.params.candidateId);
      const ticket = cvUploadTickets.get(req.cvUploadToken);

      if (
        !ticket ||
        ticket.expiresAt <= Date.now() ||
        ticket.candidateId !== candidateId
      ) {
        return res.status(403).json({
          success: false,
          error: "CV upload authorization is invalid or expired."
        });
      }

      // One upload attempt per ticket.
      cvUploadTickets.delete(req.cvUploadToken);

      const accessToken =
        await getZohoAccessToken();

      const form = new FormData();

      const blob = new Blob(
        [req.file.buffer],
        {
          type:
            req.file.mimetype ||
            "application/octet-stream"
        }
      );

      form.append(
        "id",
        candidateId
      );

      form.append(
        "content",
        blob,
        req.file.originalname
      );

      form.append(
        "type",
        "Resume"
      );

      const uploadUrl =
        "https://recruit.zoho.com/recruit/private/json/Candidates/uploadFile?version=2";

      console.log(
        "Uploading CV to Zoho Recruit:",
        uploadUrl
      );

      const response = await fetch(
        uploadUrl,
        {
          method: "POST",
          headers: {
            Authorization:
              `Zoho-oauthtoken ${accessToken}`,
            Accept: "application/json"
          },
          body: form
        }
      );

      const resultText =
        await response.text();

      console.log(
        "Zoho CV upload HTTP status:",
        response.status
      );

      // Do not log raw CV upload responses; they may contain candidate data.

      if (!response.ok) {
        console.error("Zoho CV upload failed with HTTP", response.status);
        return res.status(502).json({
          success: false,
          error: "Zoho CV upload failed."
        });
      }

      let result;

      try {
        result = JSON.parse(resultText);
      } catch {
        console.error("Zoho CV upload returned an invalid JSON response.");
        return res.status(502).json({
          success: false,
          error: "Zoho Recruit returned an invalid CV upload response."
        });
      }

      // Accept only an explicit success response from Zoho.
      const uploadMessage = String(
        result?.response?.result?.message ??
        result?.result?.message ??
        result?.message ??
        ""
      ).trim();

      const uploadStatus = String(
        result?.response?.result?.status ??
        result?.response?.status ??
        result?.data?.[0]?.status ??
        ""
      ).toLowerCase();

      const uploadCode = String(
        result?.response?.result?.code ??
        result?.data?.[0]?.code ??
        ""
      ).toUpperCase();

      const confirmedSuccess =
        uploadStatus === "success" ||
        uploadCode === "SUCCESS" ||
        /file has been attached successfully/i.test(uploadMessage);

      if (!confirmedSuccess) {
        console.error(
          "Zoho CV upload did not provide an explicit success confirmation."
        );
        return res.status(502).json({
          success: false,
          error: "Zoho Recruit did not confirm the CV upload."
        });
      }

      return res.json({
        success: true,
        candidateId
      });
    } catch (error) {
      console.error(
        "CV upload failed:",
        error?.message || "Unexpected error"
      );

      return res.status(500).json({
        success: false,
        error: "Unable to upload the CV to Zoho Recruit."
      });
    }
  }
);

// ============================================================
// Express 5 Catch-All Route
// ============================================================

app.get("/{*splat}", (req, res) => {
  res.sendFile(
    path.join(
      __dirname,
      "public",
      "index.html"
    )
  );
});

// ============================================================
// Start Server
// ============================================================

app.listen(
  PORT,
  "0.0.0.0",
  () => {
    console.log(
      `Cloudy AI Career Navigator running on port ${PORT}`
    );
  }
);
