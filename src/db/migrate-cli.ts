import { createPool, migrate } from "./pool.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const db = createPool(url);
migrate(db)
  .then((ids) => console.log(ids.length ? `applied: ${ids.join(", ")}` : "up to date"))
  .catch((e) => {
    console.error("migration failed:", e.message);
    process.exitCode = 1;
  })
  .finally(() => db.end());
