import { BROWSER_TOOL_DESCRIPTORS } from "../browser/tools.js";
// PORT-EDGE: inject (P8)
import { H2A_CLI_MCP_TOOL_NAMES } from "../../mcp.js";
// PORT-EDGE: inject (P8)
import { TRACK_READ_TOOL_DESCRIPTORS, isInjectionRegistered } from "../../inject-ports.js";
import { NATIVE_QUESTION_GUIDANCE } from "../../hosts/native-questions.js";
import { accountsTool } from "../../../../seat-usage/mcp-tool.js";

export type McpToolName = (typeof H2A_CLI_MCP_TOOL_NAMES)[number];

/**
 * SEP-1865 UI metadata on a tool definition (json-render L3, h2a spec §1.2):
 * `resourceUri` links the tool to the ui:// resource the host renders,
 * `visibility` states who sees the tool, `csp` declares the domains the
 * linked resource needs.
 */
export interface McpToolUiMeta {
  readonly resourceUri?: string;
  readonly visibility?: readonly ("model" | "app")[];
  readonly csp?: {
    readonly resourceDomains?: readonly string[];
    readonly connectDomains?: readonly string[];
  };
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: readonly string[];
    additionalProperties?: boolean;
    unevaluatedProperties?: boolean;
    [key: string]: unknown;
  };
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: {
    ui?: McpToolUiMeta;
    [key: string]: unknown;
  };
}

/**
 * Canonical tool descriptors for the in-process MCP server. Schemas are
 * intentionally permissive — wire-level validation lives in the store /
 * @sentropic/h2a invariants, not in the MCP shim.
 */
const H2A_COORDINATION_TOOL_DESCRIPTORS: McpToolDescriptor[] = [
{"name":"h2a_drive_consent_request","description":"Drive consent request. Pair/time scope; explicit dates required. Signing uses the bound MCP identity. Signatures prove key possession, not human intent.","inputSchema":{"type":"object","properties":{"to":{"type":"string"},"answerBy":{"type":"string"},"requestedNotAfter":{"type":"string"},"purpose":{"type":"string"}},"required":["to","answerBy","requestedNotAfter"],"additionalProperties":false}},
{"name":"h2a_drive_consent_respond","description":"Drive consent respond. Pair/time scope; explicit dates required. Signing uses the bound MCP identity. Signatures prove key possession, not human intent.","inputSchema":{"type":"object","properties":{"from":{"type":"string"},"requestId":{"type":"string"},"decision":{"type":"string"},"notBefore":{"type":"string"},"notAfter":{"type":"string"},"reason":{"type":"string"}},"required":["from","requestId","decision"],"additionalProperties":false}},
{"name":"h2a_drive_consent_cosign","description":"Drive consent cosign. Pair/time scope; explicit dates required. Signing uses the bound MCP identity. Signatures prove key possession, not human intent.","inputSchema":{"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"},"grantId":{"type":"string"}},"required":["from","to","grantId"],"additionalProperties":false}},
{"name":"h2a_drive_consent_revoke","description":"Drive consent revoke. Pair/time scope; explicit dates required. Signing uses the bound MCP identity. Signatures prove key possession, not human intent.","inputSchema":{"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"},"requestId":{"type":"string"},"reason":{"type":"string"}},"required":["from","to"],"additionalProperties":false}},
{"name":"h2a_drive_consent_status","description":"Drive consent status. Pair/time scope; explicit dates required. Signing uses the bound MCP identity. Signatures prove key possession, not human intent.","inputSchema":{"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"}},"required":["from","to"],"additionalProperties":false}},

  {
    name: "h2a_register_instance",
    description:
      "Register an h2a instance (PRINCIPAL / CONDUCTOR / AGENT / ...) in the local registry.",
    inputSchema: {
      type: "object",
      properties: {
        registration: {
          type: "object",
          description: "Full H2AActorRegistration record."
        }
      },
      required: ["registration"]
    }
  },
  {
    name: "h2a_discover_instances",
    description:
      "List instances from the registry, optionally filtered by role and/or scope. " +
      "Bounded and paginated: with no cursor it returns the 200 MOST RECENT inscriptions " +
      "(createdAt desc) plus { total, hasMore, nextCursor, generation, limit, returned }. " +
      "To traverse the whole registry, call again with the returned nextCursor until it is null; " +
      "keep the same role/scope/limit (or omit them and let the cursor carry them). A stale/invalid " +
      "cursor fails explicitly (cursor_stale / invalid_cursor) rather than silently restarting.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", maxLength: 64 },
        scope: { type: "string", maxLength: 256 },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
        cursor: { type: "string", minLength: 1, maxLength: 2048 }
      },
      additionalProperties: false
    }
  },
  {
    name: "h2a_read_payload",
    description:
      "Read-only chunked recovery of an oversize MCP output (a response or notification that " +
      "exceeded the frame budget). Returns base64 bytes so no UTF-8 codepoint is cut: " +
      "{ ref, encoding:'base64', data, offset, nextOffset, totalBytes, sha256, expiresAt }. " +
      "Loop while nextOffset is non-null (advancing offset by the real bytes returned), then " +
      "decode and verify sha256 after full reassembly. maxBytes is a maximum (≤65536); the server " +
      "may return fewer to stay within the frame budget. Tenant-confined; needs no signing identity.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", minLength: 1, maxLength: 512 },
        offset: { type: "integer", minimum: 0 },
        maxBytes: { type: "integer", minimum: 1, maximum: 65536, default: 65536 }
      },
      required: ["ref"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_identity_status",
    description:
      "Report this MCP server's identity readiness. A live MCP connection does NOT mean the " +
      "identity is ready: initialize / tools/list answer immediately while the shared identity is " +
      "acquired asynchronously. Returns one of { state:'identity_disabled' } (with " +
      "reason:'identity_worker_off' when H2A_IDENTITY_WORKER=off switched the worker off) | " +
      "{ state:'identity_pending', attemptId, elapsedMs, timeoutMs:20000 } | " +
      "{ state:'identity_ready', attemptId, instance, sessionId, signingAvailable } | " +
      "{ state:'identity_failed', attemptId, cause, message, retryable, elapsedMs }. " +
      "Answered from memory (no disk read); never reveals a key, private path, or ACK nonce. " +
      "While pending/failed, signed and mutating tools are refused with a bounded typed error. " +
      "A TRANSIENT failure (retryable:true — e.g. identity_timeout from a dead/contended lock) " +
      "self-heals: a later tool call runs a bounded new attempt, so status moves back to " +
      "identity_pending with a fresh attemptId. A PERMANENT failure (retryable:false) stays terminal.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "h2a_identity_quarantine",
    description: "Inspect identity commit slots in this MCP store. Dry-run by default. " +
      "Apply requires an explicit owner-signed identity.quarantine grant for the live MCP signer. " +
      "Without slots, apply moves redundant slots. Name poisoned slots explicitly to move them. " +
      "Selected files keep their bytes and a signed audit records the move.",
    inputSchema: {
      type: "object",
      properties: {
        apply: { type: "boolean", default: false },
        slots: { type: "array", minItems: 1, maxItems: 256, uniqueItems: true,
          items: { type: "string", pattern: "^[0-9a-f]{32}\\.(genesis|[0-9a-f]{64})\\.json$" } }
      },
      additionalProperties: false
    }
  },
  {
    name: "h2a_open_negotiation",
    description:
      "Open a new negotiation. The record is persisted under negotiations/<id>/state.json.",
    inputSchema: {
      type: "object",
      properties: {
        record: {
          type: "object",
          description:
            "Full H2ANegotiationRecord: { id, scope, parties, subject, status, requiredSigners, ... }."
        }
      },
      required: ["record"]
    }
  },
  {
    name: "h2a_offer",
    description:
      "Submit an initial offer (journal entry, type=propose) bearing the current artifact.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        instance: {
          type: "string",
          description: "Conductor instance id producing the offer."
        },
        artifact: {
          description: "Arbitrary JSON-serializable artifact to propose."
        },
        eventId: {
          type: "string",
          description: "Optional deterministic event id; generated if absent."
        }
      },
      required: ["negotiationId", "instance", "artifact"]
    }
  },
  {
    name: "h2a_counteroffer",
    description:
      "Submit a counter-offer (journal entry, type=counter) bearing a revised artifact.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        instance: {
          type: "string",
          description: "Conductor instance id producing the counter-offer."
        },
        artifact: {
          description: "Arbitrary JSON-serializable artifact to counter with."
        },
        eventId: {
          type: "string",
          description: "Optional deterministic event id; generated if absent."
        }
      },
      required: ["negotiationId", "instance", "artifact"]
    }
  },
  {
    name: "h2a_sign",
    description:
      "Sign the canonical {artifactHash} of an artifact with an ed25519 PEM-encoded private key. The signature is appended as a journal event with body.kind='signature'.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        instance: { type: "string" },
        artifact: {
          description: "JSON-serializable artifact whose canonical hash is signed."
        },
        privateKeyPem: {
          type: "string",
          description:
            "ed25519 PKCS#8 PEM-encoded private key contents (NOT a file path)."
        },
        eventId: { type: "string" }
      },
      required: ["negotiationId", "instance", "artifact", "privateKeyPem"]
    }
  },
  {
    name: "h2a_stabilize",
    description:
      "Stabilize a negotiation once the registered signers' ed25519 signatures form a quorum on a single artifactHash. Returns the stabilized record and the winning hash.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        eventId: {
          type: "string",
          description: "Optional deterministic id for the final 'stabilized' event."
        }
      },
      required: ["negotiationId"]
    }
  },
  {
    name: "h2a_attest_comprehension",
    description:
      "Emit a signed, non-binding comprehension-attestation for a dossier hash. When negotiationId is provided, appends an event with no artifactKind.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        instance: { type: "string" },
        dossier: {
          description: "JSON-serializable dossier. The tool computes its canonical sha256 hash."
        },
        dossierHash: { type: "string", description: "Precomputed sha256:<hex> dossier hash." },
        privateKeyPem: {
          type: "string",
          description: "ed25519 PKCS#8 PEM-encoded private key contents (NOT a file path)."
        },
        role: { type: "string", description: "Actor role; defaults to the instance's first registered role." },
        scope: { type: "string", description: "Actor scope; defaults to the instance's first registered scope or negotiation scope." },
        eventId: { type: "string" },
        at: { type: "string" },
        causationId: { type: "string" },
        correlationId: { type: "string" }
      },
      required: ["instance", "privateKeyPem"]
    }
  },
  {
    name: "h2a_declare_conflit_interet",
    description:
      "Append a declaration-interet journal event for an instance in a negotiation.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        instance: { type: "string" },
        interets: {
          type: "array",
          items: { type: "string" }
        },
        bindings: {
          type: "array",
          items: { type: "string" }
        },
        masqueImpactCollectif: { type: "boolean" },
        eventId: { type: "string" },
        at: { type: "string" }
      },
      required: ["negotiationId", "instance", "interets"]
    }
  },
  {
    name: "h2a_conflict_posture",
    description:
      "Derive postureConflit for the negotiation signers and declared subjects.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" }
      },
      required: ["negotiationId"]
    }
  },
  {
    name: "h2a_inbox",
    description:
      "Inbox dispatch — read | put | pop envelopes for a given instance.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["read", "put", "pop"] },
        instance: { type: "string" },
        envelope: { type: "object" },
        envelopeId: { type: "string" }
      },
      required: ["action", "instance"]
    }
  },
  {
    name: "h2a_send",
    description:
      "Send one signed message to a peer with fresh live presence, by exact instance or unique display name, through the local inbox (default) or configured cluster-mesh backend. Local presence also requires an existing owner PID; mirrored presence uses remote heartbeat freshness. Returns recipient_not_live when no qualifying presence exists, or send_timeout if the mesh backend has not acknowledged within 10 seconds (delivery then remains unconfirmed).",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string" },
        message: { type: "string" },
        backend: { type: "string", enum: ["local", "cluster-mesh"] }
      },
      required: ["to", "message"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_append_journal",
    description:
      "Append a journal event to a negotiation's chained journal.jsonl.",
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        payload: { type: "object" }
      },
      required: ["negotiationId", "payload"]
    }
  },
  {
    name: "h2a_escalate",
    description:
      "Escalate a negotiation to a higher control surface. Appends a journal event with type=escalate carrying { kind: 'escalation', channel, payload }.\n\n" + NATIVE_QUESTION_GUIDANCE,
    inputSchema: {
      type: "object",
      properties: {
        negotiationId: { type: "string" },
        instance: {
          type: "string",
          description: "Instance performing the escalation (acts as MANDATAIRE)."
        },
        channel: {
          type: "string",
          enum: ["advise", "decide", "alert"]
        },
        payload: {
          description: "Arbitrary JSON-serializable escalation payload."
        }
      },
      required: ["negotiationId", "instance", "channel"]
    }
  },
  {
    name: "h2a_session_open",
    description:
      "Open a live session for an instance (DEC-050/051). Writes a presence file under <root>/.h2a/presence/<sessionId>.json and returns the session plus the currently-fresh peers. The session subscribes by default to all canonical notification topics.\n\n" + NATIVE_QUESTION_GUIDANCE,
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "Identity of the live attachment (e.g. 'claude:proj-1')."
        },
        host: {
          type: "string",
          description: "Optional host CLI hint ('claude', 'codex', 'gemini', ...)."
        },
        interests: {
          type: "object",
          description: "Scopes / negotiations the session wants to observe.",
          properties: {
            scopes: { type: "array", items: { type: "string" } },
            negotiations: { type: "array", items: { type: "string" } }
          }
        },
        subscribedTopics: {
          type: "array",
          items: { type: "string" },
          description:
            "Subset of canonical notification topics to subscribe to. Defaults to all four."
        },
        sessionId: {
          type: "string",
          description: "Optional explicit session id (UUID-like). Generated if absent."
        },
        workspace: {
          type: "object",
          description:
            "Workspace this presence belongs to. Defaults to the identity's workspace root; a path outside it is refused. Reopening the owner's sessionId repairs a presence that was swept, so a conductor stays attributable.",
          properties: {
            id: { type: "string", description: "Workspace id in ws:<uuid> form." },
            path: { type: "string", description: "Filesystem path of the workspace." },
            host: { type: "string", description: "Host CLI that owns the path ('codex', 'claude', ...)." },
            label: { type: "string", description: "Human label for the workspace." },
            repo: { type: "string", description: "Optional repository the workspace belongs to." }
          },
          required: ["id", "host", "label"]
        }
      },
      required: ["instance"]
    }
  },
  {
    name: "h2a_session_close",
    description:
      "Close a previously-opened session (DEC-051). Stops the heartbeat, marks the final state, and deletes the presence file for the 'closed'/'expired' terminal states.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        state: {
          type: "string",
          enum: ["closed", "draining", "expired"],
          description: "Final state to record. Defaults to 'closed'."
        }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "h2a_discover_sessions",
    description:
      "List currently-live peer sessions (DEC-051). Reads presence files under <root>/.h2a/presence/ and filters by freshness (default expiry 90s). Optional scope/instance/name filters.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        instance: { type: "string" },
        name: {
          type: "string",
          description:
            "Case-insensitive, slug-stable substring match on the native or live presence display name. Use to find a peer by friendly name when you don't know the full instance id."
        }
      }
    }
  },
  {
    name: "h2a_nhi_report",
    description:
      "Derive a Non-Human-Identity posture (OWASP NHI Top 10 / NIST CSF) from the registry (DEC-087): per-risk findings (NHI1 offboarding, NHI4 auth, NHI5 over-privilege, NHI7 long-lived keys, NHI9 reuse) plus a summary. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        longLivedKeyMaxDays: {
          type: "number",
          description: "Keys older than this many days are flagged long-lived (NHI7). Default 90."
        }
      }
    }
  },
  {
    name: "h2a_nhi_inventory",
    description:
      "Per-identity inventory of the NHI estate (DEC-090): each instance with its active keys (fingerprint, age, long-lived flag, reuse), subagents (status, capability bound) and offboard state, plus estate totals. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        longLivedKeyMaxDays: {
          type: "number",
          description: "Keys older than this many days are flagged long-lived. Default 90."
        }
      }
    }
  },
  {
    name: "h2a_nhi_attest",
    description:
      "Emit a signed attestation of the current NHI posture (DEC-087): an ed25519-signed `event` envelope whose body carries the posture report. Actor role/scope default to the instance's registration.",
    inputSchema: {
      type: "object",
      properties: {
        instance: { type: "string" },
        privateKeyPem: {
          type: "string",
          description: "ed25519 PKCS#8 PEM-encoded private key contents (NOT a file path)."
        },
        role: { type: "string", description: "Actor role; defaults to the instance's first registered role." },
        scope: { type: "string", description: "Actor scope; defaults to the instance's first registered scope." },
        longLivedKeyMaxDays: { type: "number" }
      },
      required: ["instance", "privateKeyPem"]
    }
  },
  {
    name: "h2a_nhi_offboard",
    description:
      "Coordinated decommission of an NHI (DEC-089): revoke every active key and every active subagent of the instance, then append an offboard tombstone. Idempotent. Returns the tombstone.",
    inputSchema: {
      type: "object",
      properties: {
        instance: { type: "string" },
        reason: { type: "string" }
      },
      required: ["instance"]
    }
  },
  {
    name: "h2a_nhi_export",
    description:
      "Export an instance's active public keys as a SPIFFE-trust-bundle / JWKS-shaped object (NHI P3 interop, DEC-094). Trust-anchor material in a bundle shape; live SPIRE integration stays in an external connector.",
    inputSchema: {
      type: "object",
      properties: {
        instance: { type: "string" },
        trustDomain: { type: "string", description: "SPIFFE trust domain, e.g. example.org" }
      },
      required: ["instance", "trustDomain"]
    }
  },
  {
    name: "h2a_blockage_raise",
    description:
      "Raise a blockage (DEC-092, EVO-3) so peers in scope are notified (peer.blocked push) — distinct from the drumbeat stall and from escalation. Durable.",
    inputSchema: {
      type: "object",
      properties: {
        instance: { type: "string" },
        reason: { type: "string" },
        scope: { type: "string" },
        needs: { type: "string", description: "What would unblock it (helps a peer act)." }
      },
      required: ["instance", "reason"]
    }
  },
  {
    name: "h2a_blockage_list",
    description: "List recorded blockages (DEC-092), optionally filtered by scope or active-only.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        active: { type: "boolean", description: "Only unresolved blockages." }
      }
    }
  },
  {
    name: "h2a_blockage_resolve",
    description: "Resolve a blockage (DEC-092, idempotent); the dispatcher then pushes peer.unblocked.",
    inputSchema: {
      type: "object",
      properties: {
        instance: { type: "string" },
        by: { type: "string" }
      },
      required: ["instance"]
    }
  },
  {
    name: "h2a_agent_switch",
    description: "Attended local conductor transfer. Use full agent instance with cli=muse model=muse-ember-1.1 effort=xhigh or to=instance, optionally handover=UUID. For self use ready, release or claim with the previous envelope ID.",
    inputSchema: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"], additionalProperties: false,
      patternProperties: { "^(cli|model|effort|to|handover|ready|release|claim)$": { type: "string" } } }
  }, {
    name: "h2a_conductor",
    description:
      "Resolve the live conductor/owner of a workspace (WP-G1, read-only). conductor = the earliest active-claim live agent (WP-G1b), or the live agent registered with role CONDUCTOR (WP-G1a), or null. candidates = all in-workspace live agents. Accepts workspaceId (ws:…) or workspacePath (filesystem path).",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace id in ws:<uuid> form. Mutually exclusive with workspacePath."
        },
        workspacePath: {
          type: "string",
          description: "Filesystem path; resolved to a workspaceId via the same derivation presence uses."
        }
      }
    }
  },
  {
    name: "h2a_conductor_claim",
    description:
      "Claim the conductor role for a workspace (WP-G1b, additive/reversible). Appends a claim event and returns the post-claim conductorFor resolution — the caller sees who the conductor now is (should be itself if it won the election). Earliest live claimant wins.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "The claiming instance id (perennial, host:label:uuid12)."
        },
        workspaceId: {
          type: "string",
          description: "Workspace id in ws:<uuid> form. Mutually exclusive with workspacePath."
        },
        workspacePath: {
          type: "string",
          description: "Filesystem path; resolved to a workspaceId via the same derivation presence uses."
        }
      },
      required: ["instance"]
    }
  },
  {
    name: "h2a_conductor_release",
    description:
      "Release the conductor claim for a workspace (WP-G1b, additive/reversible). Appends a release event and returns the post-release conductorFor resolution so the caller sees the new conductor (or null if no other claimant is live).",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "The releasing instance id (perennial, host:label:uuid12)."
        },
        workspaceId: {
          type: "string",
          description: "Workspace id in ws:<uuid> form. Mutually exclusive with workspacePath."
        },
        workspacePath: {
          type: "string",
          description: "Filesystem path; resolved to a workspaceId via the same derivation presence uses."
        }
      },
      required: ["instance"]
    }
  },
  {
    name: "h2a_conductor_grant",
    description:
      "Grant the conductor piloting seat of a workspace to an existing live central-attached session (delegated to the fleet operator session; signed with the caller's active registered Ed25519 key, grantor != grantee). Piloting only: h2a_trust and agent-switch over central stay refused. Mandatory TTL (default 4h, max 24h), renewable by a new grant, revocable with h2a_conductor_revoke.",
    inputSchema: {
      type: "object",
      properties: {
        instance: {
          type: "string",
          description: "The grantee instance id (perennial, host:label:uuid12). Must differ from the caller."
        },
        workspaceId: {
          type: "string",
          description: "Workspace id in ws:<sha256> form. Mutually exclusive with workspacePath."
        },
        workspacePath: {
          type: "string",
          description: "Main repository root path; resolved to a workspaceId and gitCommonDir."
        },
        reason: {
          type: "string",
          description: "Non-empty justification for the operator grant (max 500 chars)."
        },
        ttlMs: {
          type: "number",
          description: "Optional TTL in milliseconds (default 14400000 = 4h, max 86400000 = 24h). Mutually exclusive with expiresAt."
        },
        expiresAt: {
          type: "string",
          description: "Optional ISO-8601 UTC expiry timestamp (max 24h from now). Mutually exclusive with ttlMs."
        },
        sessionId: {
          type: "string",
          description: "Optional exact grantee live sessionId to verify/bind."
        },
        keyId: {
          type: "string",
          description: "Optional exact active grantee keyId (64-hex SPKI digest) to verify/bind."
        },
        attachmentId: {
          type: "string",
          description: "Optional exact central attachmentId to verify/bind against the grantee presence."
        }
      },
      required: ["instance", "reason"]
    }
  },
  {
    name: "h2a_conductor_revoke",
    description:
      "Revoke a previously issued operator conductor seat grant by grantId (signed with the caller's active registered Ed25519 key; grantee cannot self-revoke). Effective immediately on the next conductorFor read.",
    inputSchema: {
      type: "object",
      properties: {
        grantId: {
          type: "string",
          description: "The grant decisionId returned by h2a_conductor_grant."
        },
        workspaceId: {
          type: "string",
          description: "Optional workspace id in ws:<sha256> form to cross-check the grant."
        },
        workspacePath: {
          type: "string",
          description: "Optional main repository root path to cross-check the grant."
        },
        reason: {
          type: "string",
          description: "Non-empty justification for revoking the grant (max 500 chars)."
        }
      },
      required: ["grantId", "reason"]
    }
  },
  {
    name: "h2a_conductor_launch_check",
    description:
      "DRY-RUN (D3): poll track workspace-activity and return a recommendation to launch a conductor if work is durably stalled and no conductor is live. h2a does NOT spawn anything — this is advisory only. The launch is parked pending a spawn policy and remote-trigger support. Returns: { workspaceId, trackAvailable, conductor, conductorLive, pending, stalled, recommendation, reason, suggestedHosts? }.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace id in ws:<uuid> form. Mutually exclusive with workspacePath."
        },
        workspacePath: {
          type: "string",
          description: "Filesystem path; resolved to a workspaceId via the same derivation presence uses."
        },
        idleMs: {
          type: "number",
          description: "Idle threshold in milliseconds for track workspace-activity (default 86400000 = 24h)."
        }
      }
    }
  },
  {
    name: "h2a_conductor_launch",
    description:
      "D3 EMISSION: when work is stalled and no conductor is live, EMIT a conductor-launch-request envelope to a live remote agent. Gated by confirm=true (human gate) and a 1/30min/workspace cap. h2a NEVER spawns a process — it only puts a request envelope to remote; remote executes the actual spawn. Without confirm=true, returns a DRY-RUN preview (action: 'would-emit'). Requires instance (self/sender) when confirm=true.\n\n" + NATIVE_QUESTION_GUIDANCE,
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace id in ws:<uuid> form. Mutually exclusive with workspacePath."
        },
        workspacePath: {
          type: "string",
          description: "Filesystem path; resolved to a workspaceId via the same derivation presence uses."
        },
        idleMs: {
          type: "number",
          description: "Idle threshold in milliseconds (default 86400000 = 24h)."
        },
        confirm: {
          type: "boolean",
          description: "Human gate: set true to actually emit the request. Without it, returns a DRY-RUN preview."
        },
        remote: {
          type: "string",
          description: "Optional: explicit remote instance id to target. If absent, the first live remote: agent is used."
        },
        instance: {
          type: "string",
          description: "Self (sender/signer) instance id. Required when confirm=true."
        }
      }
    }
  },
  {
    name: "h2a_loop_create",
    description: "Create an objective loop with an explicitly enrolled instance. Use allowEmpty:true only for intentional staged orchestration; no agents are spawned.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        goal: { type: "string" },
        instance: { type: "string", description: "Explicit h2a instance to enroll as the initial participant." },
        agentId: { type: "string" },
        role: { type: "string" },
        required: { type: "boolean" },
        allowEmpty: { type: "boolean", description: "Explicitly permit a staged empty loop. Never inferred." },
        autoTick: { type: "boolean", description: "Explicitly opt this loop into durable supervisor ticks. Defaults to false." },
        launch: {
          type: "object",
          additionalProperties: false,
          properties: {
            profile: { type: "string", enum: ["claude", "codex"] },
            workspace: { type: "string" },
            prompt: { type: "string" },
            model: { type: "string" },
            name: { type: "string" },
            effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "Only Codex accepts max." },
            gateway: { type: "string", enum: ["auto", "required", "off"] }
          },
          required: ["profile", "workspace", "prompt", "model", "name"]
        }
      },
      required: ["goal"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_loop_join",
    description: "Enroll an existing/live h2a instance as an objective-loop participant. Does not spawn agents.",
    inputSchema: {
      type: "object",
      properties: {
        loopId: { type: "string" },
        instance: { type: "string" },
        agentId: { type: "string" },
        role: { type: "string" },
        required: { type: "boolean" },
        launch: {
          type: "object",
          additionalProperties: false,
          properties: {
            profile: { type: "string", enum: ["claude", "codex"] },
            workspace: { type: "string" },
            prompt: { type: "string" },
            model: { type: "string" },
            name: { type: "string" },
            effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "Only Codex accepts max." },
            gateway: { type: "string", enum: ["auto", "required", "off"] }
          },
          required: ["profile", "workspace", "prompt", "model", "name"]
        }
      },
      required: ["loopId", "instance"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_loop_report",
    description: "Record useful progress from an enrolled objective-loop agent. autoJoin is an explicit recovery limited to an empty loop plus explicit instance.",
    inputSchema: { type: "object", properties: { loopId: { type: "string" }, instance: { type: "string" }, agentId: { type: "string" }, note: { type: "string" }, autoJoin: { type: "boolean" } }, required: ["loopId", "note"], additionalProperties: false }
  },
  {
    name: "h2a_loop_done",
    description: "Declare an objective loop done. With target refs, agent done records intent but cannot override refs.",
    inputSchema: { type: "object", properties: { loopId: { type: "string" }, instance: { type: "string" }, agentId: { type: "string" }, note: { type: "string" }, overrideRefs: { type: "boolean" } }, required: ["loopId"] }
  },
  {
    name: "h2a_loop_stop",
    description: "Stop an objective loop explicitly. No wake/relance occurs after stop.",
    inputSchema: { type: "object", properties: { loopId: { type: "string" }, reason: { type: "string" } }, required: ["loopId"] }
  },
  {
    name: "h2a_loop_list",
    description:
      "List objective loops in the local store (id, name, goal, status, ref/agent counts, updatedAt). Read-only.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "h2a_loop_status",
    description:
      "Read one objective loop's full state + its LAST recorded tick observation + recent journal events. Read-only. For a fresh live plan (agents/refs/inbox), run the `h2a loop tick` CLI.",
    inputSchema: {
      type: "object",
      properties: {
        loopId: {
          type: "string",
          description: "The objective loop id (from h2a_loop_list / `h2a loop list`)."
        }
      },
      required: ["loopId"]
    }
  },
  {
    name: "h2a_trust",
    description: "Grant, list or revoke exact folder trust in the signed conductor's workspace or a registered internal worktree. Grant and revoke require the claimed conductor role proof bound to the caller session (no owner-signed folder.trust grant); list and revoke only see this clone's ledger grants — the owner's grants are visible there but never withdrawable by a conductor. Grant requires workspace, profile and reason; revoke requires reason plus grantId or profile+workspace.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { action: { type: "string", enum: ["grant", "list", "revoke"] }, workspace: { type: "string" },
        profile: { type: "string", enum: ["codex", "muse", "claude", "vibe", "agy"] }, reason: { type: "string" },
        grantId: { type: "string" }, pathPrefix: { type: "string" }, includeInactive: { type: "boolean" } }
    }
  },
  {
    name: "h2a_subcontractor_hooks",
    description: "List Codex workspace hooks and their diffs, approve or refuse a listed digest, or activate it with a separate grant.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action", "workspace", "reason"],
      properties: {
        action: { type: "string", enum: ["list", "approve", "refuse", "activate"] }, workspace: { type: "string" }, reason: { type: "string" },
        key: { type: "string" }, digest: { type: "string" }
      }
    }
  },
  {
    name: "h2a_subcontractor_seats",
    description: "Read the common reserve or request and release a scoped seat. Only the signed Swarm operator may apply requests.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action", "reason"],
      properties: {
        action: { type: "string", enum: ["read", "request", "release", "apply"] }, reason: { type: "string" }, workspace: { type: "string" },
        lease: { type: "string" }, name: { type: "string" }, profile: { type: "string", enum: ["codex", "muse", "claude", "vibe", "agy"] },
        units: { type: "integer", minimum: 1 }
      }
    }
  },
  {
    name: "h2a_subcontractor_launch",
    description: "Launch an admitted Codex subcontractor with its assigned seat, exact native folder trust and activated hook digests.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["workspace", "lease", "prompt", "reason"],
      properties: { workspace: { type: "string" }, lease: { type: "string" }, prompt: { type: "string" }, reason: { type: "string" } }
    }
  },
  {
    name: "h2a_subcontractor_audit",
    description: "Read the caller's workspace journal or, with the signed Swarm control grant, the workstation journal.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["reason"],
      properties: {
        reason: { type: "string" }, workspace: { type: "string" }, workstation: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 }, before: { type: "string" }
      }
    }
  },
  {
    name: "h2a_doctor_no_tmp",
    description: "Read-only check for processes and files using /tmp in the MCP startup workspace and its Git lanes. Returns OK, OFFENDERS or UNAVAILABLE. Same scope and output as h2a doctor no-tmp.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "h2a_workspace_lanes",
    description: "Read workspace lane states and count observed dependency installations in the MCP workspace.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "h2a_run",
    description:
      "Launch one background Claude, Codex, AGY, Muse or Vibe agent in an existing workspace through the canonical h2a run runtime. AGY, Muse and Vibe are direct (no llm-mesh gateway); AGY supports run-once mode through stream-json stdin/output; Muse supports run-once mode through exec --prompt-file (0600 run-state file, never argv) + --json + --approval-mode never with supervisor-owned isolation. Claude models use a reserved review/challenge pool; build requires allowClaudeBuild:true. Quota failures never retry or fall back; repeat the same name to read a headless completion. Vibe delegated builds run headless by default (and headless Vibe also accepts role review) in a dedicated linked Git worktree with an authorized conductor or swarm, keeping the user's h2a MCP (enabled via h2a host setup --host vibe --write) and a worktree-local temp directory. Pass headless:false for an interactive Vibe session. Responds within 50 seconds: returns verified session metadata when finished, otherwise {state:\"launching\",launchId,retrySafe:false} while the server continues launching. Repeat h2a_run with the same name to read its current state; that name is idempotent for this MCP server lifetime, including after completion or caller cancellation, and never launches or delivers the brief again. Never creates a branch or worktree.\n\n" + NATIVE_QUESTION_GUIDANCE,
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", enum: ["claude", "codex", "agy", "muse", "vibe"] },
        name: {
          type: "string",
          pattern: "^[A-Za-z0-9_-]{1,64}$", description: "Send only the name to read a launch's status in this MCP server."
        },
        workspace: {
          type: "string",
          description:
            "Absolute existing directory within the MCP server startup workspace; /tmp is refused."
        },
        prompt: {
          type: "string",
          minLength: 1,
          maxLength: 65536,
          description:
            "Initial prompt. Never serialized into agent argv (stdin for Claude/Codex/AGY, 0600 run-state prompt file for Muse or Vibe headless)."
        },
        background: { type: "boolean", const: true, description: "Always true on MCP; may be omitted." },
        gateway: {
          type: "string",
          enum: ["auto", "required", "off"],
          description: "Direct by default: auto (the default) and off both launch direct; only required opts a Claude session into the local llm-mesh gateway. AGY, Muse and Vibe are always direct, so required is rejected for them."
        },
        headless: {
          type: "boolean",
          description: "Run once; AGY maps this to stream-json input/output and keeps the prompt on stdin; Muse maps this to exec --prompt-file (0600 run-state file) + --json + --approval-mode never with supervisor-owned isolation. Vibe uses --prompt-file, streaming output and a bounded watchdog."
        },
        h2aSidecar: { type: "boolean" },
        idleTimeoutMs: { type: "integer", minimum: 1000, maximum: 899999, description: "Headless Vibe idle watchdog delay. Defaults to 120000 ms. Independent of maxDurationMs: a run may idle up to this delay many times inside its total budget." },
        maxDurationMs: { type: "integer", minimum: 1, maximum: 10800000, description: "Headless Vibe total run budget in milliseconds. Defaults to 3600000 (60 min) for role build and headless role review. The hard ceiling is 10800000 (180 min) and longer or non-positive values are refused. Independent of idleTimeoutMs; the effective limit is reported in result.json and in every repeated h2a_run status." },
        completionMarker: { type: "string", minLength: 1, maxLength: 128, description: "Headless Vibe completion marker required on the final output line (default DONE). An exit 0 without this marker triggers bounded session resume instead of reporting success." },
        maxResumes: { type: "integer", minimum: 0, maximum: 10, description: "Headless Vibe bounded automatic --resume attempts of the same session when exit 0 lacks the completion marker (default 4, max 10). After the bound, the run reports state incomplete." },
        agent: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$",
          description: "AGY agent override; rejected for Claude, Codex, Muse and Vibe."
        },
        model: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$"
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "AGY accepts low, medium or high, maps max to high (except gemini-4-carbon, which refuses max), and rejects xhigh with a typed error. Other profiles accept low|medium|high|xhigh. Claude and Codex also accept max for models that support it. Muse accepts max and maps effort to its native --reasoning-effort."
        },
        role: { type: "string", enum: ["review", "challenge", "build"], description: "AGY Claude credits: reviews and adversarial challenges first; build requires allowClaudeBuild:true. Headless Vibe accepts build (default headless) and review (with headless:true)." },
        allowClaudeBuild: { type: "boolean", description: "Explicit opt-in to spend the reserved AGY Claude pool on a build role." },
        outputFile: { type: "string", description: "Absolute expected AGY Claude headless artifact path. Completion reports missing or unchanged output separately from captured logs." },
        bare: {
          type: "boolean",
          description: "Claude under the gateway only: true opts into bare mode (skips onboarding but strips Claude's native tools/hooks/skills); omitted or false keeps the native tools (the default)."
        }
      },
      required: ["name"],
      anyOf: [{ maxProperties: 1 }, { required: ["profile", "workspace", "prompt"] }],
      additionalProperties: false
    }
  },
  {
    name: "h2a_focus_build",
    description:
      "Validate a Focus DecisionDossierDocument (or ReportDocument) JSON file and build a single portable offline HTML dossier in a bounded off-loop worker process, running the same focus-kit validator, diagram renderer and atomic file writer as `h2a focus build` without shelling out to the CLI or blocking the central event loop. Both input and output must be absolute paths within the MCP server startup workspace (/tmp and OS temp directories are refused, symlinks escaping the workspace are refused, output must end with .html and never overwrites non-.html files or symlinks, and output must differ from input). Every result includes rendererIdentity (h2aVersion, rendererVersion, validatorVersion, renderer, rendererDigest, dsElementsVersion, diagramCanvasVersion) and, when serving an h2a version older than installed on disk, a non-blocking staleWarning (code 'focus-renderer-stale') surfaced prominently. Returns { ok: true, output, bytes, warnings, rendererIdentity, staleWarning? } on completion, { ok: true, pending: true, jobId, state, output, rendererIdentity, staleWarning? } if the bounded wait is exceeded so the caller can fetch completion with h2a_focus_build_result, or { ok: false, error, refusals, rendererIdentity, staleWarning? } carrying all builder refusal messages verbatim.",
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "string",
          minLength: 1,
          description:
            "Absolute path to an existing DecisionDossierDocument JSON file (schema: focus-kit dossier.schema.json / dossier.v2.schema.json) or ReportDocument JSON file within the MCP server startup workspace; /tmp is refused."
        },
        output: {
          type: "string",
          minLength: 1,
          description:
            "Absolute path to the portable .html file to write within the MCP server startup workspace; must end with .html, must differ from input, and /tmp is refused."
        }
      },
      required: ["input", "output"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_focus_submit_build",
    description:
      "Validate inputs immediately and enqueue an asynchronous off-loop Focus dossier build job returning { ok: true, jobId, state: 'queued', rendererIdentity, staleWarning? } without blocking the central event loop (warnings only when serving an older h2a version than installed on disk). Supports local portable HTML emission (output) and/or publication to the bound Sentropic artifact surface via the artifacts_ensure + artifacts_publish release flow keeping access restricted (publish), or both together. Poll or await completion with h2a_focus_build_result({ jobId, waitMs? }).",
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "string",
          minLength: 1,
          description:
            "Absolute path to an existing DecisionDossierDocument or ReportDocument JSON file within the MCP server startup workspace; /tmp is refused."
        },
        output: {
          type: "string",
          minLength: 1,
          description:
            "Optional absolute path to the portable .html file to write within the MCP server startup workspace; must end with .html, differ from input, and avoid /tmp. Required unless publish is enabled."
        },
        publish: {
          type: "object",
          description:
            "Optional artifact publication target keeping restricted access ({} uses the workspace binding and bound Sentropic federation).",
          properties: {
            enabled: { type: "boolean", description: "Explicit enable toggle (defaults to true when publish object is passed)." },
            federation: { type: "string", minLength: 1, description: "Optional declared OAuth/MCP federation name." },
            workspaceRef: { type: "string", minLength: 1, description: "Optional explicit Sentropic workspaceRef override." },
            artifactId: { type: "string", minLength: 1, description: "Optional existing artifactId to publish a new release into." },
            previousManifest: {
              type: "string",
              minLength: 1,
              description: "Optional absolute workspace path to previous focus.manifest.json for R3/R4 revision checks."
            },
            expectedCurrentReleaseId: {
              type: "string",
              description: "Optional optimistic concurrency release id expected as current before publishing."
            },
            title: { type: "string", minLength: 1, maxLength: 160, description: "Optional artifact display title." },
            description: { type: "string", maxLength: 2000, description: "Optional short artifact description." },
            icon: { type: "string", minLength: 1, maxLength: 32, description: "Optional short lowercase icon name." },
            idempotencyKey: { type: "string", minLength: 1, description: "Optional caller idempotency key for artifacts_ensure/artifacts_publish." }
          },
          additionalProperties: false
        },
        mode: {
          type: "string",
          enum: ["decision", "report"],
          description: "Optional Focus presentation mode ('decision' default, or 'report' with renderer 'vue')."
        },
        target: {
          type: "string",
          enum: ["document", "artifact"],
          description: "Optional HTML shell target ('document' standalone offline default, or 'artifact' shell fragment)."
        },
        renderer: {
          type: "string",
          enum: ["svelte", "vue"],
          description: "Optional Focus renderer backend ('svelte' default, or opt-in 'vue')."
        },
        themeCss: {
          type: "string",
          minLength: 1,
          maxLength: 262144,
          description: "Optional validated theme CSS text embedded after base styles."
        },
        themeId: {
          type: "string",
          minLength: 1,
          description: "Optional theme identifier set on the root attribute."
        }
      },
      required: ["input"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_focus_build_result",
    description:
      "Retrieve the status or completed output of an asynchronous Focus dossier build submitted with h2a_focus_submit_build (or timed out from h2a_focus_build), waiting up to waitMs (bounded at 20000 ms, default 15000 ms). Survives MCP client reconnects via durable central job journaling. Includes rendererIdentity (actual worker versions and renderer.html digest) and, when serving an older h2a version than installed on disk, a non-blocking staleWarning ('focus-renderer-stale').",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          minLength: 1,
          description: "UUID returned by h2a_focus_submit_build or a timed-out h2a_focus_build call."
        },
        waitMs: {
          type: "integer",
          minimum: 0,
          maximum: 20000,
          default: 15000,
          description: "Bounded maximum time in milliseconds to wait for completion before returning current job state (0..20000)."
        }
      },
      required: ["jobId"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_focus_check",
    description:
      "Validate a Focus DecisionDossierDocument (or ReportDocument) JSON file against the common FA-H1 artifact gate (schema, readability, R2/R5/R6 anchors, doc.ref header anchor, focus:<ref> bindingName ceiling, 1 MiB canonical size ceiling, and R3/R4 revision rules when previousManifest is supplied) without mutating any file. All paths must be absolute paths within the MCP server startup workspace (/tmp and escaping symlinks are refused). Every result includes rendererIdentity (h2aVersion, rendererVersion, validatorVersion, renderer, rendererDigest, dsElementsVersion, diagramCanvasVersion) and, when serving an h2a version older than installed on disk, a non-blocking staleWarning ('focus-renderer-stale').",
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "string",
          minLength: 1,
          description:
            "Absolute path to an existing Focus DecisionDossierDocument or ReportDocument JSON file within the MCP server startup workspace; /tmp is refused."
        },
        previousManifest: {
          type: "string",
          minLength: 1,
          description:
            "Optional absolute path to a previous focus.manifest.json file within the MCP server startup workspace to enforce R3 (anchor kind/family stability) and R4 (no reuse of retired refs)."
        }
      },
      required: ["input"],
      additionalProperties: false
    }
  },
  {
    name: "h2a_focus_template",
    description:
      "Return the Focus decision dossier template JSON(s) shipped in the plugin focus-kit (dossier.template.json for v1 decision dossiers, dossier.evidence.template.json for v2 embedded-evidence dossiers). Omit kind (or pass 'all') to return both templates; pass kind='dossier' or kind='evidence' for a single template. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["dossier", "evidence", "all"],
          description:
            "Which shipped template to return: 'dossier' (v1 dossier.template.json), 'evidence' (v2 dossier.evidence.template.json), or 'all' (both, default)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "h2a_remote_status",
    description:
      "Remote-control status (safe direction). Reports link, agent and kill-flag state via the same service as the `h2a remote status` CLI verb; enabled by default (`H2A_REMOTE_CONTROL=0` disables it). Never run `h2a remote up`, `h2a remote on` or `h2a cluster enroll` — those are terminal-only verbs for the human at the terminal.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "h2a_remote_off",
    description:
      "Remote-control off (safe direction). Stops sharing one session from the site via the same service as the `h2a remote off` CLI verb (under an older Remote agent it stops every shared session instead, and the answer then has `stoppedAll: true`); enabled by default (`H2A_REMOTE_CONTROL=0` disables it). Never run `h2a remote up`, `h2a remote on` or `h2a cluster enroll` — those are terminal-only verbs for the human at the terminal.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "h2a_remote_kill",
    description:
      "Remote-control kill (safe direction). Releases remote leases, closes the link, stops the agent and sets the local kill flag via the same service as the `h2a remote kill` CLI verb; enabled by default (`H2A_REMOTE_CONTROL=0` disables it). Never run `h2a remote up`, `h2a remote on` or `h2a cluster enroll` — those are terminal-only verbs for the human at the terminal.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "h2a_remote_rc",
    description:
      "Remote-control /h2a:rc (request-only). Asks to share the caller's attached session from a linked workspace; it never approves, starts the agent or shares anything. Only the human approves, on a trusted local prompt; until the workspace is linked the request pauses locally. Takes no argument; enabled by default (`H2A_REMOTE_CONTROL=0` disables it).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "h2a_central_status",
    description:
      "Shared MCP central status (read-only): running generation, attachments, durable operator pause, the passive version drift of an unmanaged npm -g install (servedVersion = version the central process runs, installedVersion = version now on disk, driftDetected, entry digests), bridgeVersionDrift (live attachments whose bridge version differs from installedVersion or is unknown, with session/instance id, both versions, and hint 'reload plugins (/reload-plugins) or relaunch the session'), plus any unmanaged handover in progress. Same data as the `h2a central status` CLI verb.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "h2a_central_handover",
    description:
      "Sanctioned handover of the shared MCP central to the installed npm -g version without closing host stdio sessions (quiesce-and-swap). mode \"check\" (default, open to every caller): physical double-pass and isolated precheck of the installed payload; the running central is never touched. mode \"execute\": restricted to callers registered with an allowed role (default CONTROL, e.g. swarm; setting h2a.central.handoverExecute) and to the owner CLI `h2a central handover`; returns {state:\"handover_scheduled\",handoverId} at once while a detached coordinator drains admitted work (deferred_busy past drainTimeoutMs), swaps to the installed version and rolls back to the running central on any failure. Never writes the operator pause. mode \"status\": the durable trace of handoverId (or of the active one) plus central status. Calls issued during the swap window wait, or receive a retry-safe not_started refusal.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["check", "execute", "status"] },
        handoverId: { type: "string", maxLength: 128 },
        drainTimeoutMs: { type: "integer", minimum: 50, maximum: 120000 }
      },
      additionalProperties: false
    }
  }
];

/**
 * The one h2a endpoint serves coordination plus Track's read-only MCP tools.
 * Track exports its descriptors and dispatcher from the same package surface,
 * so the two transports cannot drift on schema or argument validation.
 */
export const H2A_CLI_MCP_TOOL_DESCRIPTORS: McpToolDescriptor[] = [
  ...H2A_COORDINATION_TOOL_DESCRIPTORS,
  ...BROWSER_TOOL_DESCRIPTORS,
  accountsTool,
  ...TRACK_READ_TOOL_DESCRIPTORS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as McpToolDescriptor["inputSchema"]
  }))
];

const descriptorNames = new Set(H2A_CLI_MCP_TOOL_DESCRIPTORS.map((tool) => tool.name));
// PORT-EDGE: inject (P10): Track descriptors arrive via registerTrackMcp, so a bare
// import before host registration (e.g. published-install qualification) must not
// throw. Registered hosts keep the eager invariant; assertInjected() stays the
// boot-time fail-fast for a missing registration (same pattern as registry/manifest).
if (isInjectionRegistered("registerTrackMcp")) {
  for (const name of H2A_CLI_MCP_TOOL_NAMES) {
    if (!descriptorNames.has(name)) {
      throw new Error(`h2a MCP tool descriptor missing for ${name}`);
    }
  }
}
