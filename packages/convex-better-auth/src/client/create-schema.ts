import type { BetterAuthDBSchema, DBFieldAttribute } from "better-auth/db";

const resolveCdTarget = (
  relativeDir: string | null,
  cwdBasename: string
): string | null => {
  if (relativeDir === "") {
    return null;
  }
  if (relativeDir !== null) {
    return relativeDir;
  }
  return cwdBasename;
};

// Manually add fields to index on for schema generation,
// all fields in the schema specialFields are automatically indexed.
// Indexes are generated with their fields in the order given here. The
// adapter matches equality fields in alphabetical order, followed by the
// range field (lt, gt...) and then the sort field, so list them that way.
// Indexes on fields a table doesn't have, such as plugin fields when the
// plugin isn't used, are skipped.
export const indexFields = {
  account: [
    "accountId",
    ["accountId", "providerId"],
    ["providerId", "userId"],
    // Better Auth 1.7 findCredentialAccount
    ["accountId", "providerId", "userId"],
  ],
  rateLimit: ["key", "lastRequest"],
  session: [
    "expiresAt",
    ["expiresAt", "userId"],
    // listSessions with onlyActiveSessions: userId + expiresAt > now
    ["userId", "expiresAt"],
    "userId",
  ],
  verification: ["expiresAt", "identifier"],
  user: [
    ["email", "name"],
    "name",
    "userId",
    // Stripe plugin
    "stripeCustomerId",
    // Admin plugin listUsers sorted by createdAt. Without it, the sort reads
    // the whole table in one query, which fails past Convex's read limit.
    "createdAt",
  ],
  oauthConsent: [
    ["clientId", "userId"],
    // OAuth provider plugin
    ["clientId", "referenceId", "userId"],
  ],
  organization: [
    // Stripe plugin
    "stripeCustomerId",
  ],
  // Organization plugin. Single field indexes are listed too, since a
  // compound index starting with a field replaces the field's own index.
  member: ["organizationId", ["organizationId", "userId"]],
  teamMember: ["teamId", ["teamId", "userId"]],
  invitation: [
    "organizationId",
    "email",
    // Also used by the SSO plugin with expiresAt > now
    ["email", "organizationId", "status", "expiresAt"],
    ["organizationId", "status"],
  ],
  organizationRole: ["organizationId", ["organizationId", "role"]],
  // SIWE plugin
  walletAddress: [["address", "chainId"]],
  // SSO plugin
  ssoProvider: ["domain"],
  // OAuth provider plugin
  oauthClient: ["referenceId"],
  oauthRefreshToken: [["clientId", "userId"]],
  // API key plugin
  apikey: ["expiresAt"],
  // Stripe plugin
  subscription: [
    ["referenceId", "status"],
    "stripeSubscriptionId",
    "stripeCustomerId",
  ],
  // SCIM plugin
  scimGroupMember: [
    ["connectionId", "groupId"],
    ["connectionId", "groupId", "scimUserId"],
    ["connectionId", "scimUserId"],
  ],
  scimManagedConnectionEvent: [["connectionRecordId", "sequence"]],
  scimManagedCredential: [
    "connectionRecordId",
    ["connectionRecordId", "status"],
  ],
  scimProjectionGrant: [["provisioningDomainId", "userId"]],
  // /Users and /Groups list a connection's resources sorted by orderKey
  scimGroup: [["connectionId", "orderKey"]],
  scimUser: [
    ["provisioningDomainId", "userId"],
    ["connectionId", "orderKey"],
  ],
};

// Tables where Better Auth creates rows with an id it chooses (forceAllowId)
// and relies on the primary key to reject a second row with the same id:
// reserveVerificationValue (magic link, email OTP, SIWE) and the OAuth
// provider's private_key_jwt replay check. The convex plugin does the same in
// jwks, to create a single signing key. Convex picks _id itself, so the chosen
// id is stored in an indexed customId field and the adapter enforces it like a
// primary key.
export const customIdTables = ["verification", "oauthClientAssertion", "jwks"];
export const customIdField = "customId";

// Return map of unique, sortable, indexed and reference fields
const specialFields = (tables: BetterAuthDBSchema) =>
  Object.fromEntries(
    Object.entries(tables)
      .map(([key, table]) => {
        const fields = Object.fromEntries(
          Object.entries(table.fields)
            .map(([fieldKey, field]) => [
              field.fieldName ?? fieldKey,
              {
                ...(field.sortable ? { sortable: true } : {}),
                ...(field.unique ? { unique: true } : {}),
                // Fields Better Auth marks for an index, as the Drizzle and
                // Prisma generators do
                ...(field.index ? { index: true } : {}),
                ...(field.references ? { references: field.references } : {}),
              },
            ])
            .filter(([_key, value]) =>
              typeof value === "object" ? Object.keys(value).length > 0 : true
            )
        );
        return [key, fields];
      })
      .filter(([_key, value]) =>
        typeof value === "object" ? Object.keys(value).length > 0 : true
      )
  );

// Order of equality fields in generated table-level indexes, and in which the
// adapter looks them up. Code unit order, so it doesn't depend on the locale
// of the machine that generates the schema or of the Convex runtime.
export const compareFieldNames = (a: string, b: string) =>
  a < b ? -1 : a > b ? 1 : 0;

const mergedIndexFields = (tables: BetterAuthDBSchema) =>
  Object.fromEntries(
    Object.entries(tables).map(([key, table]) => {
      // Table-level indexes declared by Better Auth (1.7+). These are for
      // equality lookups, and the adapter matches equality fields in
      // alphabetical order, so sort them.
      const tableIndexes = (table.indexes ?? []).map((index) => {
        const fields = index.fields
          .map((i) => table.fields[i]?.fieldName ?? i)
          .sort(compareFieldNames);
        return fields.length === 1 ? fields[0]! : fields;
      });
      const manualIndexes = (
        indexFields[key as keyof typeof indexFields]
          ?.filter((index) =>
            [index].flat().every((field) => field in table.fields)
          )
          .map((index) => {
            return typeof index === "string"
              ? (table.fields[index]?.fieldName ?? index)
              : index.map((i) => table.fields[i]?.fieldName ?? i);
          }) || []
      )
        .concat(tableIndexes)
        // Field order matters for Convex indexes, so [a, b] and [b, a] are
        // different indexes.
        .filter(
          (index, idx, all) =>
            all.findIndex(
              (other) => [other].flat().join("_") === [index].flat().join("_")
            ) === idx
        );
      const specialFieldIndexes = Object.keys(
        specialFields(tables)[key as keyof ReturnType<typeof specialFields>] ||
          {}
      ).filter(
        (index) =>
          !manualIndexes.some((m) =>
            Array.isArray(m) ? m[0] === index : m === index
          )
      );
      return [key, manualIndexes.concat(specialFieldIndexes)];
    })
  );

export const createSchema = async ({
  file,
  tables,
}: {
  tables: BetterAuthDBSchema;
  file?: string;
}) => {
  // Hide these node builtins from Convex's esbuild so it doesn't try to
  // resolve them at bundle time. Only runs from the better-auth CLI.
  const path = await import(["p", "a", "t", "h"].join(""));
  const fs = await import(["f", "s"].join(""));
  const cwd = process.cwd();
  const baseName = path.basename(path.resolve(cwd, file ?? ""));
  // if the target directory is named "convex", they're almost definitely
  // generating the schema in the wrong directory, likely would replace the
  // app schema
  if (baseName === "convex") {
    throw new Error(
      "Better Auth schema must be generated in the Better Auth component directory."
    );
  }

  const findProjectRoot = (dir: string): string | null => {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    return findProjectRoot(parent);
  };

  const projectRoot = findProjectRoot(cwd);
  const relativeDir =
    projectRoot !== null
      ? path.relative(projectRoot, cwd).split(path.sep).join("/")
      : null;
  // The Better Auth CLI passes an absolute path, show it relative to cwd
  const outputFile =
    file &&
    path.relative(cwd, path.resolve(cwd, file)).split(path.sep).join("/");
  const generateCommand = `npx auth generate${outputFile ? ` --output ${outputFile}` : ""}`;
  const cdTarget = resolveCdTarget(relativeDir, path.basename(cwd));
  const commandBlock = cdTarget
    ? ` *   cd ${cdTarget}\n *   ${generateCommand}`
    : ` *   ${generateCommand}`;

  let code: string = `/**
 * This file is auto-generated. Do not edit this file manually.
 * To regenerate the schema, from your project root:
 *
${commandBlock}
 *
 * To customize the schema, generate to an alternate file and import
 * the table definitions to your schema file. See
 * https://labs.convex.dev/better-auth/features/local-install#adding-custom-indexes.
 */

import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const tables = {
`;

  for (const tableKey in tables) {
    const table = tables[tableKey]!;
    const modelName = table.modelName;

    // No id fields in Convex schema
    const fields = Object.fromEntries(
      Object.entries(table.fields).filter(([key]) => key !== "id")
    );

    function getType(name: string, field: DBFieldAttribute) {
      const type = field.type as
        | "string"
        | "number"
        | "boolean"
        | "date"
        | "json"
        | `${"string" | "number"}[]`;

      const typeMap: Record<typeof type, string> = {
        string: `v.string()`,
        boolean: `v.boolean()`,
        number: `v.number()`,
        date: `v.number()`,
        json: `v.string()`,
        "number[]": `v.array(v.number())`,
        "string[]": `v.array(v.string())`,
      } as const;
      return typeMap[type];
    }

    const hasCustomId =
      customIdTables.includes(tableKey) && !(customIdField in fields);

    const indexes = (
      mergedIndexFields(tables)[tableKey as keyof typeof mergedIndexFields] ||
      []
    )
      .concat(hasCustomId ? [customIdField] : [])
      .map((index) => {
        const indexArray = Array.isArray(index) ? index : [index];
        const indexName = indexArray.join("_");
        return `.index("${indexName}", ${JSON.stringify(indexArray)})`;
      });

    const schema = `${modelName}: defineTable({
${Object.keys(fields)
  .map((field) => {
    const attr = fields[field]!;
    const type = getType(field, attr as DBFieldAttribute);
    const optional = (fieldSchema: string) =>
      attr.required
        ? fieldSchema
        : `v.optional(v.union(v.null(), ${fieldSchema}))`;
    return `    ${attr.fieldName ?? field}: ${optional(type)},`;
  })
  .concat(hasCustomId ? [`    ${customIdField}: v.optional(v.string()),`] : [])
  .join("\n")}
  })${indexes.length > 0 ? `\n    ${indexes.join("\n    ")}` : ""},\n`;
    code += `  ${schema}`;
  }

  code += `};

const schema = defineSchema(tables);

export default schema;
`;

  return {
    code,
    path: file ?? "./schema.ts",
    overwrite: true,
  };
};
