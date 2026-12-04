import { loadConfig } from "../config/env.js";
import { openDatabase } from "./client.js";

const config = loadConfig();
const connection = await openDatabase({ ...config, autoMigrate: true });
await connection.close();

console.log("Database migrations completed.");
