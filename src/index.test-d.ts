import * as fs from "node:fs/promises";
import { createFileSystemState, type FileSystem } from "./index";

const fileSystem: FileSystem = fs;

createFileSystemState({
  fs: fileSystem,
  generateToken: () => "token",
  path: ".chat-state",
});
