module.exports = async ({ github, context, core }) => {
  const { owner, repo } = context.repo;

  const workflowFile = process.env.WORKFLOW_FILE;
  const jobName = process.env.JOB_NAME;
  const os = process.env.TARGET_OS;
  const arch = process.env.TARGET_ARCH;
  const skipOnFailure = process.env.SKIP_ON_FAILURE?.toLowerCase() === 'true';

  // 默认只认 success；开启 skip_on_failure 后，历史 failure 也视为已执行过。
  // cancelled / timed_out / skipped 等结论仍不匹配。
  const allowedConclusions = new Set(
    skipOnFailure ? ['success', 'failure'] : ['success']
  );

  const branch =
    process.env.TARGET_BRANCH ||
    context.payload.pull_request?.head?.ref ||
    context.ref.replace(/^refs\/heads\//, '');

  // 统一去重键：PR 事件下 context.sha 是临时合并提交，而 Runs API 的
  // head_sha 记录的是 PR 分支头提交；用 pull_request.head.sha 才能跨事件匹配。
  const headSha = context.payload.pull_request?.head?.sha || context.sha;

  const skip = (value, runId = '') => {
    core.setOutput('skip', String(value));
    core.setOutput('matched_run_id', String(runId));
  };

  // 移除 Job 名内的事件名（如末尾的 " (push)"，或括号内作为一项的
  // ", push"），使 push / pull_request 下同一矩阵 Job 归一化为同一名字。
  const normalizeJobName = name =>
    name
      .trim()
      .replace(/\b(?:push|pull_request|pull_request_target|workflow_dispatch|schedule|merge_group)\b/gi, '')
      .replace(/,\s*,/g, ',')
      .replace(/\(\s*,/g, '(')
      .replace(/,\s*\)/g, ')')
      .replace(/\(\s*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

  const normalizedName = normalizeJobName(jobName);

  // os / arch 为可选校验：传入时确认 job_name 含该字面量，防止不同矩阵项误判；
  // 不传则跳过，直接用完整 job_name 匹配（job_name 本身已唯一标识 Job）。
  const osCheck = os ? os.toLowerCase() : '';
  const archCheck = arch ? arch.toLowerCase() : '';
  if (
    (osCheck && !normalizedName.includes(osCheck)) ||
    (archCheck && !normalizedName.includes(archCheck))
  ) {
    core.setFailed(
      `job_name 必须包含传入的系统和架构：${os || '(未传)'}/${arch || '(未传)'}`
    );
    return;
  }

  core.info(`仓库：${owner}/${repo}`);
  core.info(`工作流：${workflowFile}`);
  core.info(`分支：${branch}`);
  core.info(`提交：${headSha}`);
  core.info(`事件：${context.eventName}`);
  core.info(`系统：${os || '(未传)'}`);
  core.info(`架构：${arch || '(未传)'}`);
  core.info(`失败也跳过：${skipOnFailure ? '是' : '否'}`);
  core.info(`任务：${jobName}`);

  try {
    // 查询同一个 Workflow、提交和分支的历史运行；不按事件过滤，
    // 这样 push 与 pull_request 两种触发方式可以互相去重。
    const runs = await github.paginate(
      github.rest.actions.listWorkflowRuns,
      {
        owner,
        repo,
        workflow_id: workflowFile,
        head_sha: headSha,
        branch,
        per_page: 100
      }
    );

    for (const run of runs) {
      // 不检查当前正在运行的 Workflow。
      if (run.id === context.runId) continue;

      if (
        run.status !== 'completed' ||
        !allowedConclusions.has(run.conclusion) ||
        run.head_sha !== headSha ||
        run.head_branch !== branch
      ) {
        continue;
      }

      // 必须确认对应的 Matrix Job 也成功，而不是只看整个 Workflow。
      const jobs = await github.paginate(
        github.rest.actions.listJobsForWorkflowRun,
        {
          owner,
          repo,
          run_id: run.id,
          filter: 'latest',
          per_page: 100
        }
      );

      // 可复用工作流（workflow_call）中 GitHub 会给 Job 名加上
      // "<调用方 job 名> / " 前缀，而调用方拿不到该前缀，因此除精确相等外
      // 还允许归一化后以 " / <job_name>" 结尾，避免任意子串误命中。
      const matchedJob = jobs.find(job => {
        const name = normalizeJobName(job.name);
        return (
          (name === normalizedName ||
            name.endsWith(` / ${normalizedName}`)) &&
          job.status === 'completed' &&
          allowedConclusions.has(job.conclusion)
        );
      });

      if (matchedJob) {
        core.notice(
          matchedJob.conclusion === 'success'
            ? `该任务已成功执行过。之前的工作流运行：${run.id}`
            : `该任务此前执行失败，按 skip_on_failure 跳过。之前的工作流运行：${run.id}`
        );
        skip(true, run.id);
        return;
      }
    }

    core.notice(
      skipOnFailure
        ? '未找到之前执行成功或失败的匹配任务。'
        : '未找到之前运行成功的匹配任务。'
    );
    skip(false);
  } catch (error) {
    // API 查询失败时不跳过，避免误跳过 CI。
    core.warning(
      `去重检查失败，CI 将继续执行：${error.message}`
    );
    skip(false);
  }
};
