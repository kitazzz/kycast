import { createJoin } from "./join.js";
import { createQuery } from "./query.js";
import { createTable } from "./table.js";
import type { KyselyDb } from "./types.js";

export function kycast<DB>(db: KyselyDb<DB>, options: { dialect?: "tailordb" } = {}) {
  const tailorDB = options.dialect === "tailordb";
  return {
    innerJoin: createJoin(db, "innerJoin", tailorDB),
    leftJoin: createJoin(db, "leftJoin", tailorDB),
    rightJoin: createJoin(db, "rightJoin", tailorDB),
    fullJoin: createJoin(db, "fullJoin", tailorDB),
    query: createQuery(db),
    table: createTable(db, tailorDB),
  };
}
