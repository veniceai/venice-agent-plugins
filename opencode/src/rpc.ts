import { Rpc } from "@opencode/plugin/rpc"

const balanceSnapshotSchema = {
  type: "object",
  properties: {
    status: {
      type: "string",
      enum: [
        "ok",
        "low",
        "depleted",
        "no_key",
        "invalid_key",
        "quota_exceeded",
        "error",
      ],
    },
    usd: { type: ["number", "null"] },
    diem: { type: ["number", "null"] },
    bundledCredits: { type: ["number", "null"] },
    accessPermitted: { type: ["boolean", "null"] },
    nextEpochBegins: { type: ["string", "null"] },
    keyExpiration: { type: ["string", "null"] },
    updatedAt: { type: "number" },
    error: { type: "string" },
  },
  required: [
    "status",
    "usd",
    "diem",
    "bundledCredits",
    "accessPermitted",
    "nextEpochBegins",
    "keyExpiration",
    "updatedAt",
  ],
  additionalProperties: false,
} as const

export const VeniceRpc = Rpc.define({
  id: "venice",
  methods: {
    getBalance: {
      input: {
        type: "object",
        properties: {
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: balanceSnapshotSchema,
    },
  },
  events: {
    balanceUpdated: {
      schema: balanceSnapshotSchema,
    },
  },
})
