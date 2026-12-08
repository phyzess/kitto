import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface WorkflowTemplateSpec {
  name: string;
  summary: string;
  requiredArgs: readonly string[];
  optionalArgs: readonly string[];
  source: string;
}

const BATCH_SLICE_TEMPLATE = `import json

slices = args["slices"]
verify_cmd = args.get("verify_cmd", "")
workspace_mode = args.get("workspace", "branch")
worker_model = args.get("model", "inherit")
verify_model = args.get("verify_model", "flash")

slice_schema = {
    "type": "object",
    "properties": {
        "slice": {"type": "string"},
        "status": {"type": "string", "enum": ["done", "blocked"]},
        "changedPaths": {"type": "array", "items": {"type": "string"}},
        "commandsRun": {"type": "array", "items": {"type": "string"}},
        "summary": {"type": "string"},
    },
    "required": ["slice", "status", "changedPaths", "commandsRun", "summary"],
}

phase("Execute slices")
results = await parallel(
    slices,
    lambda item: agent(
        prompt=(
            f"Slice: {item['name']}\\n"
            f"Objective: {item['objective']}\\n"
            f"In-scope paths (exclusive): {', '.join(item.get('inScope', []))}\\n"
            f"Out-of-scope paths: {', '.join(item.get('outOfScope', []))}\\n"
            f"Verification command: {item.get('verify', verify_cmd)}\\n"
            "Implement only within inScope, run the verification command, and return exact commandsRun and changedPaths."
        ),
        schema=slice_schema,
        role=f"Slice {item['name']}",
        workspace=workspace_mode,
        model=worker_model,
    ),
)

for row in results:
    log(f"{row['slice']}: {row['status']} ({len(row['changedPaths'])} files)")

verification = None
merge_required = workspace_mode in ("branch", "share")
if verify_cmd and not merge_required:
    phase("Verify")
    verification = await agent(
        prompt=(
            f"Run the verification command without modifying product code: {verify_cmd}\\n"
            f"Slice summaries: {json.dumps(results)}\\n"
            "Return pass/fail with exact command output excerpts."
        ),
        schema={
            "type": "object",
            "properties": {
                "passed": {"type": "boolean"},
                "commandsRun": {"type": "array", "items": {"type": "string"}},
                "summary": {"type": "string"},
            },
            "required": ["passed", "commandsRun", "summary"],
        },
        role="Verifier",
        workspace="inherit",
        model=verify_model,
    )
    log(f"Verification passed={verification['passed']}")
elif merge_required and verify_cmd:
    log("Slices ran in isolated workspaces; merge changes into main working tree before running whole-repo verification.")

print(json.dumps({"slices": results, "mergeRequired": merge_required, "verification": verification}, indent=2))
`;

const MULTI_ANGLE_REVIEW_TEMPLATE = `import json

scope = args["scope"]
angles = args.get("angles", ["correctness", "security", "tests", "scope"])
review_model = args.get("model", "inherit")

angle_schema = {
    "type": "object",
    "properties": {
        "angle": {"type": "string"},
        "verdict": {"type": "string", "enum": ["pass", "needs_revision", "reject"]},
        "findings": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "file": {"type": "string"},
                    "line": {"type": "integer"},
                    "severity": {"type": "string", "enum": ["high", "medium", "low"]},
                    "issue": {"type": "string"},
                    "requiredFix": {"type": "string"},
                },
                "required": ["file", "severity", "issue", "requiredFix"],
            },
        },
    },
    "required": ["angle", "verdict", "findings"],
}

phase("Parallel review")
reviews = await parallel(
    angles,
    lambda angle: agent(
        prompt=(
            f"Read-only review angle: {angle}.\\n"
            f"Target diff or paths: {scope}\\n"
            "Do not edit any files. Inspect only real code evidence and report concrete findings with file, line, severity, and requiredFix."
        ),
        schema=angle_schema,
        role=f"Review ({angle})",
        type_name="research",
        workspace="inherit",
        model=review_model,
    ),
)

for item in reviews:
    log(f"{item['angle']}: {item['verdict']} ({len(item['findings'])} findings)")

verdicts = [item["verdict"] for item in reviews]
overall = "reject" if "reject" in verdicts else "needs_revision" if "needs_revision" in verdicts else "pass"
print(json.dumps({"overall": overall, "independentReview": False, "reviews": reviews}, indent=2))
`;

const REPRO_FIX_VERIFY_TEMPLATE = `import json

bug = args["bug"]
repro_cmd = args["repro_cmd"]
verify_cmd = args.get("verify_cmd", repro_cmd)
in_scope = args.get("in_scope", [])
max_rounds = min(int(args.get("max_rounds", 2)), 2)
worker_model = args.get("model", "inherit")
verify_model = args.get("verify_model", "flash")

phase("Reproduce")
repro = await agent(
    prompt=(
        f"Bug report: {bug}\\n"
        f"Run minimal reproduction without modifying product code: {repro_cmd}\\n"
        "Confirm whether the failure reproduces and identify the root cause with file paths and line numbers."
    ),
    schema={
        "type": "object",
        "properties": {
            "reproduced": {"type": "boolean"},
            "rootCause": {"type": "string"},
            "evidence": {"type": "string"},
        },
        "required": ["reproduced", "rootCause", "evidence"],
    },
    role="Reproducer",
    workspace="inherit",
    model=verify_model,
)
log(f"Reproduced={repro['reproduced']}")

if not repro["reproduced"]:
    print(json.dumps({"status": "not_reproduced", "repro": repro}, indent=2))
else:
    fixer = agent(
        prompt=(
            f"You are fixing a reproduced bug within in-scope paths: {', '.join(in_scope) or 'repository scope'}.\\n"
            "Make minimal, well-tested changes and report exact changedPaths and commandsRun."
        ),
        role="Fixer",
        workspace="inherit",
        model=worker_model,
    )
    history = []
    passed = False
    feedback = f"Root cause: {repro['rootCause']}\\nEvidence: {repro['evidence']}"
    for round_index in range(1, max_rounds + 1):
        phase(f"Fix round {round_index}")
        fix_res = await fixer(
            f"Round {round_index}. Apply fix and run {verify_cmd}. Context:\\n{feedback}",
            {
                "type": "object",
                "properties": {
                    "changedPaths": {"type": "array", "items": {"type": "string"}},
                    "commandsRun": {"type": "array", "items": {"type": "string"}},
                    "summary": {"type": "string"},
                },
                "required": ["changedPaths", "commandsRun", "summary"],
            },
        )
        phase(f"Verify round {round_index}")
        verify_res = await agent(
            prompt=(
                f"Without editing product code, run: {verify_cmd}\\n"
                f"Confirm the original bug is resolved: {bug}\\n"
                f"Changed paths: {json.dumps(fix_res['changedPaths'])}"
            ),
            schema={
                "type": "object",
                "properties": {
                    "passed": {"type": "boolean"},
                    "commandsRun": {"type": "array", "items": {"type": "string"}},
                    "failureDetail": {"type": "string"},
                },
                "required": ["passed", "commandsRun", "failureDetail"],
            },
            role=f"Verifier R{round_index}",
            workspace="inherit",
            model=verify_model,
        )
        history.append({"round": round_index, "fix": fix_res, "verify": verify_res})
        log(f"Round {round_index} passed={verify_res['passed']}")
        if verify_res["passed"]:
            passed = True
            break
        feedback = verify_res["failureDetail"]
    del fixer
    print(json.dumps({"status": "passed" if passed else "needs_escalation", "repro": repro, "rounds": history}, indent=2))
`;

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplateSpec[] = [
  {
    name: 'batch-slice',
    summary: 'Parallel disjoint implementation slices with optional read-only verification phase',
    requiredArgs: ['slices'],
    optionalArgs: ['verify_cmd', 'workspace', 'model', 'verify_model'],
    source: BATCH_SLICE_TEMPLATE,
  },
  {
    name: 'multi-angle-review',
    summary: 'Read-only parallel review across correctness, security, tests, and scope angles',
    requiredArgs: ['scope'],
    optionalArgs: ['angles', 'model'],
    source: MULTI_ANGLE_REVIEW_TEMPLATE,
  },
  {
    name: 'repro-fix-verify',
    summary: 'Bounded reproduce -> root-cause -> fix -> verify loop (max 2 rounds)',
    requiredArgs: ['bug', 'repro_cmd'],
    optionalArgs: ['verify_cmd', 'in_scope', 'max_rounds', 'model', 'verify_model'],
    source: REPRO_FIX_VERIFY_TEMPLATE,
  },
];

const USAGE = `Usage: workflow-template.ts list [--json]
       workflow-template.ts render <name> [--out PATH]

Templates:
  batch-slice         Parallel disjoint slices + verification
  multi-angle-review  Read-only multi-angle PR/diff review
  repro-fix-verify    Reproduce -> fix -> verify loop (max 2 rounds)`;

function fail(message: string, code = 2): never {
  process.stderr.write(`workflow-template: ${message}\n`);
  process.exit(code);
}

function main(): void {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const [command, ...rest] = argv;
  if (command === 'list') {
    const json = rest.includes('--json');
    const unknown = rest.find((arg) => arg !== '--json');
    if (unknown) fail(`unknown flag ${unknown}`, 64);
    const items = WORKFLOW_TEMPLATES.map(({ name, summary, requiredArgs, optionalArgs }) => ({
      name,
      summary,
      requiredArgs,
      optionalArgs,
    }));
    if (json) {
      process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
    } else {
      for (const item of items) {
        process.stdout.write(`${item.name.padEnd(20)} ${item.summary}\n`);
      }
    }
    return;
  }
  if (command === 'render') {
    const name = rest[0];
    if (!name || name.startsWith('-')) fail('missing template name');
    let outPath: string | undefined;
    for (let index = 1; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === '--out') {
        const value = rest[index + 1];
        if (!value || value.startsWith('-')) fail('--out needs a file path');
        outPath = resolve(value);
        index += 1;
        continue;
      }
      fail(`unknown flag ${arg}`, 64);
    }
    const template = WORKFLOW_TEMPLATES.find((item) => item.name === name);
    if (!template) fail(`unknown template: ${name}`);
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, template.source, 'utf8');
      process.stdout.write(`${outPath}\n`);
    } else {
      process.stdout.write(template.source);
    }
    return;
  }
  fail(`unknown command: ${command}`);
}

main();
