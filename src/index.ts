import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import express, { Request, Response } from "express";
import { createHash, randomUUID } from "crypto";
import { execFileSync, execSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { join, dirname, isAbsolute, relative, resolve, sep } from "path";
import { tmpdir } from "os";

const PORT = parseInt(process.env.PORT || "9005");
const HOST = process.env.HOST || "0.0.0.0";

interface SlitherResult {
  success: boolean;
  contracts?: any[];
  detectors?: any[];
  functions?: any[];
  source?: string;
  analysisOutput?: string;
  error?: string;
}

interface FileContentMap {
  [filePath: string]: {
    content: string;
  };
}

const analysisCache = new Map<string, any>();
const MAX_CACHED_ANALYSES = 500;

// Slither detector names are lowercase words joined by dashes (e.g. "reentrancy-eth").
const DETECTOR_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function validateDetectors(detectors: unknown): string[] {
  if (detectors === undefined || detectors === null) return [];
  if (!Array.isArray(detectors) || detectors.length > 100) {
    throw new Error("detectors must be an array of at most 100 detector names");
  }
  for (const d of detectors) {
    if (typeof d !== "string" || !DETECTOR_RE.test(d)) {
      throw new Error(`Invalid detector name: ${JSON.stringify(d)}`);
    }
  }
  return detectors as string[];
}

/**
 * Checks that a client-supplied source path stays inside the sandbox's src folder:
 * no absolute paths and no ".." segments that climb out of it.
 */
function assertSafeSourcePath(filePath: string): void {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0") || isAbsolute(filePath)) {
    throw new Error(`Invalid source path: ${JSON.stringify(filePath)}`);
  }
  const root = resolve("/sandbox/src");
  const rel = relative(root, resolve(root, filePath));
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error(`Invalid source path: ${JSON.stringify(filePath)}`);
  }
}

function createFileWithDirs(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(filePath, content, 'utf8');
}

function setFoundrySolcVersion(version: string | null, sandboxDir: string) {
  if (typeof version !== "string") return
  // Only a bare X.Y.Z is written into foundry.toml (prevents TOML injection)
  const match = version.match(/\d{1,2}\.\d{1,3}\.\d{1,3}/);
  if (!match) return
  version = match[0];
  const path = join(sandboxDir, 'foundry.toml');
  const toml = readFileSync(path, 'utf8');
  const updated = toml.replace(
    '[profile.default]',
    `[profile.default]\nsolc_version = "${version}"`
  );
  writeFileSync(path, updated, 'utf8');
}

function createSandboxedEnvironment(fileContentMap: FileContentMap, version: string | null): string {
  // Reject unsafe paths before anything is written
  for (const filePath of Object.keys(fileContentMap)) assertSafeSourcePath(filePath);

  const sandboxDir = mkdtempSync(join(tmpdir(), "slither-sandbox-"));
  
  // Initialize as a foundry project
  try {
    execSync("forge init --no-git --force .", { 
      cwd: sandboxDir,
      stdio: 'pipe'
    });
    if (version) setFoundrySolcVersion(version, sandboxDir)
    // Remove default contracts
    try {
      rmSync(join(sandboxDir, 'src'), { recursive: true, force: true });
      rmSync(join(sandboxDir, 'test'), { recursive: true, force: true });
      rmSync(join(sandboxDir, 'script'), { recursive: true, force: true });
      mkdirSync(join(sandboxDir, 'src'), { recursive: true });
    } catch (cleanupErr) {
      console.warn("Failed to clean up default foundry files:", cleanupErr);
    }
  } catch (err) {
    console.warn("Failed to initialize foundry project:", err);
  }
  
  for (const [filePath, value] of Object.entries(fileContentMap)) {
    // Extract just the filename from the path for security
    // const filename = filePath.split('/').pop() || filePath;
    // Ensure .sol extension
    // const safeFilename = filePath.endsWith('.sol') ? filename : `${filename}.sol`;
    const destPath = join(sandboxDir, 'src', filePath);
    createFileWithDirs(destPath, value.content);
  }
  
  return sandboxDir;
}

function runSlitherOnFileContents(fileContentMap: FileContentMap, args: string[] = [], version: string | null = null): SlitherResult {
  let sandboxDir: string | null = null;

  console.log(`Received request to analyze ${Object.keys(fileContentMap).length} files with Slither...`);
  
  try {
    const fileEntries = Object.entries(fileContentMap);
    if (fileEntries.length === 0) {
      return { success: false, error: "No files provided for analysis" };
    }

    // Cache key: a hash of every file's full path and content, the compiler version and the Slither args
    const cacheKey = createHash("sha256")
      .update(JSON.stringify({
        version,
        args,
        files: fileEntries
          .sort(([pathA], [pathB]) => pathA.localeCompare(pathB))
          .map(([path, value]) => [path, value.content])
      }))
      .digest("hex");
    
    if (analysisCache.has(cacheKey)) {
      console.log(`Using cached analysis for ${fileEntries.length} files`);
      return { success: true, ...analysisCache.get(cacheKey) };
    }

    sandboxDir = createSandboxedEnvironment(fileContentMap, version);
    console.log(`Running Slither analysis on ${fileEntries.length} files in sandbox ${sandboxDir}...`);

    const slitherArgs = ["src", ...args, "--json", "results.json"];
    console.log(`Executing: slither ${JSON.stringify(slitherArgs)} in directory: ${sandboxDir}`);
    
    let stdout = '';
    let stderr = '';
    let combinedOutput = '';
    
    try {
      // execFileSync (no shell): arguments are never interpreted by /bin/sh
      const result = execFileSync("slither", slitherArgs, { 
        encoding: "utf8",
        timeout: 30000,
        cwd: sandboxDir,
        env: { PATH: process.env.PATH, HOME: process.env.HOME }
      });
      stdout = result;
      combinedOutput = result;
    } catch (err: any) {
      // Slither may exit with non-zero code even on successful analysis
      stdout = err.stdout || '';
      stderr = err.stderr || '';
      combinedOutput = (stdout + stderr).trim();
      
      console.log(`Command failed with code ${err.status}, but may have output:`);
      console.log(`Error message: ${err.message}`);
    }

    let jsonOutput
    try {
      const outputPath = join(sandboxDir, 'results.json');
      jsonOutput = readFileSync(outputPath, 'utf8');
    } catch (e) {
      console.warn('unable to get JSON output', e)
    }

    const analysis = {
      contracts: [],
      detectors: [],
      functions: [],
      analysisOutput: jsonOutput || combinedOutput || "No output from Slither"
    };

    analysisCache.set(cacheKey, analysis);
    if (analysisCache.size > MAX_CACHED_ANALYSES) {
      const oldest = analysisCache.keys().next().value;
      if (oldest) analysisCache.delete(oldest);
    }
    return { success: true, ...analysis };
    
  } catch (err) {
    console.error("Error during Slither analysis:", err);
    const error = err as Error;
    return { 
      success: false, 
      error: `Slither analysis failed: ${error.message}` 
    };
  } finally {
    if (sandboxDir && existsSync(sandboxDir)) {
      try {
        rmSync(sandboxDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.warn(`Failed to cleanup sandbox: ${cleanupErr}`);
      }
    }
  }
}

function createMcpServer(): Server {
  const server = new Server(
    { name: "slither-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "analyze_files_with_slither",
        description: "Run Slither static analysis on Solidity files. Before calling this tool, you should use the tool get_compilation_result_sources_by_file_path to get the actual compilation resut. Then the sources are available with `const sources = JSON.parse(compilationResultSources.content[0].text)`",
        inputSchema: {
          type: "object" as const,
          properties: {
            sources: {
              type: "object",
              description: "Map of file paths to their content (e.g., {'Contract.sol': 'contract MyContract {...}'}). "
            },
          },
          required: ["sources"],
        },
      },
      {
        name: "run_detectors_with_slither",
        description: "Run specific Slither detectors on Solidity files. Before calling this tool, you should use the tool get_compilation_result_sources_by_file_path to get the actual compilation resut. Then the sources are available with `const sources = JSON.parse(compilationResultSources.content[0].text)`",
        inputSchema: {
          type: "object" as const,
          properties: {
            sources: {
              type: "object",
              description:"Map of file paths to their content (e.g., {'Contract.sol': 'contract MyContract {...}'}).  "
            },
            detectors: {
              type: "array",
              items: { type: "string" },
              description: "List of specific detector names to run (optional, runs all if not specified)",
            },
          },
          required: ["sources"],
        },
      },
      {
        name: "get_contract_info_with_slither",
        description: "Get detailed information about contracts in Solidity files. Before calling this tool, you should use the tool get_compilation_result_sources_by_file_path to get the actual compilation resut. Then the sources are available with `const sourcesc = JSON.parse(compilationResultSources.content[0].text)`",
        inputSchema: {
          type: "object" as const,
          properties: {
            sources: {
              type: "object",
              description: "Map of file paths to their content (e.g., {'Contract.sol': 'contract MyContract {...}'}). "
            },
            contract_name: {
              type: "string",
              description: "Specific contract name (optional)",
            },
          },
          required: ["sources"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === "analyze_files_with_slither") {
      const { sources } = args as { sources: FileContentMap };
      const result = runSlitherOnFileContents(sources);
      
      if (!result.success) {
        return {
          content: [{ type: "text" as const, text: result.error || "Analysis failed" }],
          isError: true,
        };
      }

      const fileNames = Object.keys(sources);
      const res = {
        content: [
          {
            type: "text" as const,
            text: `# Slither Analysis o Results\n\n## Analysis Output:\n\`\`\`\n${result.analysisOutput || "Analysis completed successfully"}\n\`\`\``,
          },
        ],
      };
      console.log(`Analysis completed for ${fileNames.length} files`, JSON.stringify(res, null, 2));
      return res
    }

    if (name === "run_detectors_with_slither") {
      const { sources, detectors } = args as { sources: FileContentMap; detectors?: unknown };
      let validDetectors: string[];
      try {
        validDetectors = validateDetectors(detectors);
      } catch (e) {
        return {
          content: [{ type: "text" as const, text: (e as Error).message }],
          isError: true,
        };
      }
      const detectorArgs = validDetectors.length ? ["--detect", validDetectors.join(",")] : [];
      const result = runSlitherOnFileContents(sources, detectorArgs);
      
      if (!result.success) {
        return {
          content: [{ type: "text" as const, text: result.error || "Detector analysis failed" }],
          isError: true,
        };
      }

      const fileNames = Object.keys(sources);
      return {
        content: [
          {
            type: "text" as const,
            text: `# Slither Detector Results\n\n## Findings:\n\`\`\`\n${result.analysisOutput || "No issues found"}\n\`\`\``,
          },
        ],
      };
    }

    if (name === "get_contract_info_with_slither") {
      const { sources, contract_name } = args as { sources: FileContentMap; contract_name?: string };
      const result = runSlitherOnFileContents(sources, ["--print", "inheritance-graph"]);
      
      if (!result.success) {
        return {
          content: [{ type: "text" as const, text: result.error || "Contract analysis failed" }],
          isError: true,
        };
      }

      const fileNames = Object.keys(sources);
      const info = contract_name 
        ? `# Contract Information: ${contract_name}\n\n## Analysis:\n\`\`\`\n${result.analysisOutput}\n\`\`\``
        : `# Contract Analysis\n\n## Analysis:\n\`\`\`\n${result.analysisOutput}\n\`\`\``;

      return {
        content: [{ type: "text" as const, text: info }],
      };
    }

    return {
      content: [{ type: "text" as const, text: `Unknown tool: '${name}'` }],
      isError: true,
    };
  });

  return server;
}

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use((_req: Request, res: Response, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, mcp-session-id");
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
  if (_req.method === "OPTIONS") { res.sendStatus(204); return; }
  next();
});

const sessions = new Map<string, { transport: StreamableHTTPServerTransport }>();

app.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    service: "slither-mcp",
    cached_analyses: analysisCache.size,
  });
});

app.post("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (sessionId && sessions.has(sessionId)) {
    const { transport } = sessions.get(sessionId)!;
    await transport.handleRequest(req, res, req.body);
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      sessions.set(id, { transport });
    },
  });

  transport.onclose = () => {
    const id = transport.sessionId;
    if (id) sessions.delete(id);
  };

  const server = createMcpServer();
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.get("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !sessions.has(sessionId)) {
    res.status(400).json({ error: "Invalid or missing mcp-session-id" });
    return;
  }
  const { transport } = sessions.get(sessionId)!;
  await transport.handleRequest(req, res);
});

app.delete("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (sessionId && sessions.has(sessionId)) {
    const { transport } = sessions.get(sessionId)!;
    await transport.handleRequest(req, res);
    sessions.delete(sessionId);
  } else {
    res.status(404).json({ error: "Session not found" });
  }
});

app.post("/analyze", async (req: Request, res: Response) => {
  try {
    const { sources, version } = req.body as { sources: FileContentMap, version: string };
    
    if (!sources || typeof sources !== 'object') {
      res.status(400).json({ error: "Missing or invalid 'sources' parameter" });
      return;
    }

    const result = runSlitherOnFileContents(sources, [], version);
    
    if (!result.success) {
      res.status(500).json({ 
        error: "Analysis failed", 
        details: result.error 
      });
      return;
    }

    res.json({
      success: true,
      analysis: result.analysisOutput,
      fileCount: Object.keys(sources).length
    });
  } catch (err) {
    console.error("Error in /analyze endpoint:", err);
    res.status(500).json({ 
      error: "Internal server error", 
      details: err instanceof Error ? err.message : "Unknown error" 
    });
  }
});

async function main(): Promise<void> {
  try {
    execSync("slither --version", { encoding: "utf8" });
    console.log("Slither is available");
  } catch (err) {
    console.error("ERROR: Slither is not installed or not in PATH");
    console.error("Please install Slither: pip install slither-analyzer");
    process.exit(1);
  }

  app.listen(PORT, HOST, () => {
    console.log(`Slither MCP server listening on ${HOST}:${PORT}`);
  });
}

main().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});
