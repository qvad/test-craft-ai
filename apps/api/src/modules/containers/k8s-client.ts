import { Readable, Writable } from 'stream';
import * as k8s from '@kubernetes/client-node';
import { config } from '../../config/index.js';
import { logger } from '../../common/logger.js';
import { ExecTimeoutError } from './types.js';

/**
 * The exec status channel sends { status: 'Success' } for exit code 0 and
 * { status: 'Failure', reason: 'NonZeroExitCode', details: { causes:
 * [{ reason: 'ExitCode', message: '<code>' }] } } otherwise.
 */
export function exitCodeFromStatus(status: k8s.V1Status): number {
  if (status.status === 'Success') return 0;
  const cause = status.details?.causes?.find((c) => c.reason === 'ExitCode');
  const code = Number(cause?.message);
  return Number.isInteger(code) && code !== 0 ? code : 1;
}

export class K8sClient {
  // Kubernetes is optional. The clients are built on first use, so the API
  // starts on a machine with no kubeconfig and only K8s calls fail there.
  private clients?: {
    kc: k8s.KubeConfig;
    coreApi: k8s.CoreV1Api;
    exec: k8s.Exec;
    log: k8s.Log;
  };

  private connect() {
    if (this.clients) return this.clients;

    const kc = new k8s.KubeConfig();
    if (config.k8s.inCluster) {
      kc.loadFromCluster();
    } else if (config.k8s.configPath) {
      kc.loadFromFile(config.k8s.configPath);
    } else {
      kc.loadFromDefault();
    }

    this.clients = {
      kc,
      coreApi: kc.makeApiClient(k8s.CoreV1Api),
      exec: new k8s.Exec(kc),
      log: new k8s.Log(kc),
    };
    return this.clients;
  }

  private get kc(): k8s.KubeConfig {
    return this.connect().kc;
  }

  private get coreApi(): k8s.CoreV1Api {
    return this.connect().coreApi;
  }

  private get exec(): k8s.Exec {
    return this.connect().exec;
  }

  private get log(): k8s.Log {
    return this.connect().log;
  }

  get core(): k8s.CoreV1Api {
    return this.coreApi;
  }

  get kubeConfig(): k8s.KubeConfig {
    return this.kc;
  }

  async createPod(pod: k8s.V1Pod): Promise<k8s.V1Pod> {
    const namespace = pod.metadata?.namespace || config.k8s.namespace;
    const podName = pod.metadata?.name;
    const image = pod.spec?.containers?.[0]?.image;

    logger.debug(
      { podName, namespace, image, operation: 'CREATE_POD_START' },
      `[K8s] Creating pod ${podName}`
    );

    try {
      const response = await this.coreApi.createNamespacedPod(namespace, pod);
      logger.info(
        {
          podName: response.body.metadata?.name,
          namespace,
          uid: response.body.metadata?.uid,
          operation: 'CREATE_POD_SUCCESS'
        },
        `[K8s] Pod ${response.body.metadata?.name} created successfully`
      );
      return response.body;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      logger.error(
        { err, podName, namespace, errorMessage, operation: 'CREATE_POD_FAILED' },
        `[K8s] Failed to create pod ${podName}: ${errorMessage}`
      );
      throw err;
    }
  }

  async deletePod(name: string, namespace: string = config.k8s.namespace): Promise<void> {
    logger.debug(
      { podName: name, namespace, operation: 'DELETE_POD_START' },
      `[K8s] Deleting pod ${name}`
    );

    try {
      await this.coreApi.deleteNamespacedPod(name, namespace);
      logger.info(
        { podName: name, namespace, operation: 'DELETE_POD_SUCCESS' },
        `[K8s] Pod ${name} deleted successfully`
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      logger.error(
        { err, podName: name, namespace, errorMessage, operation: 'DELETE_POD_FAILED' },
        `[K8s] Failed to delete pod ${name}: ${errorMessage}`
      );
      throw err;
    }
  }

  async getPod(name: string, namespace: string = config.k8s.namespace): Promise<k8s.V1Pod> {
    const response = await this.coreApi.readNamespacedPod(name, namespace);
    return response.body;
  }

  async getPodStatus(name: string, namespace: string = config.k8s.namespace): Promise<string | undefined> {
    const pod = await this.getPod(name, namespace);
    const phase = pod.status?.phase;
    logger.debug(
      { podName: name, namespace, phase, operation: 'GET_POD_STATUS' },
      `[K8s] Pod ${name} status: ${phase}`
    );
    return phase;
  }

  async listPods(
    labelSelector: string,
    namespace: string = config.k8s.namespace
  ): Promise<k8s.V1Pod[]> {
    logger.debug(
      { labelSelector, namespace, operation: 'LIST_PODS_START' },
      `[K8s] Listing pods with selector: ${labelSelector}`
    );

    const response = await this.coreApi.listNamespacedPod(
      namespace,
      undefined,
      undefined,
      undefined,
      undefined,
      labelSelector
    );

    const podCount = response.body.items.length;
    logger.debug(
      { labelSelector, namespace, podCount, operation: 'LIST_PODS_RESULT' },
      `[K8s] Found ${podCount} pods matching selector`
    );

    return response.body.items;
  }

  async getAvailableRunner(language: string): Promise<k8s.V1Pod | null> {
    const labelSelector = `testcraft.io/language=${language},testcraft.io/pool=warm`;

    logger.debug(
      { language, labelSelector, operation: 'FIND_WARM_POD_START' },
      `[K8s] Looking for available ${language} runner`
    );

    const pods = await this.listPods(labelSelector);

    // Find a ready pod
    const readyPod = pods.find((pod) => {
      const containerStatuses = pod.status?.containerStatuses || [];
      return containerStatuses.every((cs) => cs.ready);
    });

    if (readyPod) {
      logger.info(
        {
          language,
          podName: readyPod.metadata?.name,
          podCount: pods.length,
          operation: 'FIND_WARM_POD_SUCCESS'
        },
        `[K8s] Found available ${language} runner: ${readyPod.metadata?.name}`
      );
    } else {
      logger.debug(
        { language, totalPods: pods.length, operation: 'FIND_WARM_POD_NONE' },
        `[K8s] No ready ${language} runner available (${pods.length} total pods found)`
      );
    }

    return readyPod || null;
  }

  async execInPod(
    podName: string,
    namespace: string,
    command: string[],
    stdin?: string,
    options: { timeoutMs?: number } = {}
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const startTime = Date.now();

    logger.debug(
      {
        podName,
        namespace,
        command: command.join(' '),
        hasStdin: !!stdin,
        stdinLength: stdin?.length,
        operation: 'EXEC_IN_POD_START'
      },
      `[K8s] Executing command in pod ${podName}: ${command[0]}`
    );

    // Collect raw bytes and decode once, so a UTF-8 character split across
    // two websocket frames is not broken.
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const collect = (chunks: Buffer[]) =>
      new Writable({
        write(chunk, encoding, callback) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
          callback();
        },
      });
    const captured = () => ({
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      let conn: { close(): void } | undefined;
      let timer: NodeJS.Timeout | undefined;

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn();
      };

      const fail = (err: Error) =>
        settle(() => {
          logger.error(
            {
              err,
              podName,
              namespace,
              command: command.join(' '),
              errorMessage: err.message,
              duration: Date.now() - startTime,
              operation: 'EXEC_IN_POD_FAILED'
            },
            `[K8s] Command execution FAILED in ${podName}: ${err.message}`
          );
          reject(err);
        });

      if (options.timeoutMs) {
        timer = setTimeout(() => {
          conn?.close();
          fail(new ExecTimeoutError(podName, options.timeoutMs!));
        }, options.timeoutMs);
      }

      this.exec.exec(
        namespace,
        podName,
        'runner',
        command,
        collect(stdoutChunks),
        collect(stderrChunks),
        // A Buffer, not a string: client-node sizes the frame by string length,
        // which cuts multi-byte UTF-8 code.
        stdin ? Readable.from(Buffer.from(stdin, 'utf8')) : null,
        false,
        (status: k8s.V1Status) =>
          settle(() => {
            const exitCode = exitCodeFromStatus(status);
            const output = captured();
            const duration = Date.now() - startTime;

            logger.debug(
              {
                podName,
                namespace,
                exitCode,
                duration,
                stdoutLength: output.stdout.length,
                stderrLength: output.stderr.length,
                statusReason: status.reason,
                statusMessage: status.message,
                operation: 'EXEC_IN_POD_COMPLETE'
              },
              `[K8s] Command completed in ${podName} - exit: ${exitCode}, duration: ${duration}ms`
            );

            resolve({ ...output, exitCode });
          })
      ).then((ws) => {
        conn = ws;
        if (settled) {
          ws.close();
          return;
        }
        ws.on('close', () => {
          if (stdin) {
            // client-node closes the socket itself when stdin ends, so no status
            // arrives. The caller checks the result (copyToPod checks the size).
            settle(() => resolve({ ...captured(), exitCode: 0 }));
          } else {
            fail(new Error(`Exec in ${podName} closed before the command reported an exit status`));
          }
        });
      }).catch((err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async copyToPod(
    podName: string,
    namespace: string,
    content: string,
    destPath: string
  ): Promise<void> {
    logger.debug(
      {
        podName,
        namespace,
        destPath,
        contentLength: content.length,
        operation: 'COPY_TO_POD_START'
      },
      `[K8s] Copying ${content.length} bytes to ${podName}:${destPath}`
    );

    // Use exec with cat to write content to file
    const command = ['sh', '-c', `cat > ${destPath}`];
    await this.execInPod(podName, namespace, command, content);

    // The stdin exec reports no exit status, so check the written size.
    const expected = Buffer.byteLength(content, 'utf8');
    const check = await this.execInPod(podName, namespace, ['sh', '-c', `wc -c < ${destPath}`]);
    const written = parseInt(check.stdout.trim(), 10);
    if (check.exitCode !== 0 || written !== expected) {
      throw new Error(
        `Copy to ${podName}:${destPath} failed: wrote ${Number.isNaN(written) ? 'no' : written} of ${expected} bytes`
      );
    }

    logger.debug(
      { podName, namespace, destPath, operation: 'COPY_TO_POD_COMPLETE' },
      `[K8s] Copy to ${podName}:${destPath} completed`
    );
  }

  async getPodLogs(
    podName: string,
    namespace: string = config.k8s.namespace,
    tailLines: number = 100
  ): Promise<string> {
    logger.debug(
      { podName, namespace, tailLines, operation: 'GET_POD_LOGS_START' },
      `[K8s] Fetching last ${tailLines} log lines from ${podName}`
    );

    const response = await this.coreApi.readNamespacedPodLog(
      podName,
      namespace,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tailLines
    );

    logger.debug(
      { podName, logLength: response.body.length, operation: 'GET_POD_LOGS_COMPLETE' },
      `[K8s] Retrieved ${response.body.length} bytes of logs from ${podName}`
    );

    return response.body;
  }

  async waitForPodReady(
    podName: string,
    namespace: string = config.k8s.namespace,
    timeoutMs: number = 30000
  ): Promise<boolean> {
    const startTime = Date.now();
    let pollCount = 0;
    let lastPhase = '';

    logger.debug(
      { podName, namespace, timeoutMs, operation: 'WAIT_POD_READY_START' },
      `[K8s] Waiting for pod ${podName} to become ready (timeout: ${timeoutMs}ms)`
    );

    while (Date.now() - startTime < timeoutMs) {
      pollCount++;
      try {
        const pod = await this.getPod(podName, namespace);
        const phase = pod.status?.phase || 'Unknown';

        if (phase !== lastPhase) {
          logger.debug(
            {
              podName,
              phase,
              previousPhase: lastPhase,
              pollCount,
              elapsed: Date.now() - startTime,
              operation: 'WAIT_POD_PHASE_CHANGE'
            },
            `[K8s] Pod ${podName} phase changed: ${lastPhase || 'none'} -> ${phase}`
          );
          lastPhase = phase;
        }

        if (phase === 'Running') {
          const containerStatuses = pod.status?.containerStatuses || [];
          const allReady = containerStatuses.every((cs) => cs.ready);

          if (allReady) {
            const duration = Date.now() - startTime;
            logger.info(
              {
                podName,
                namespace,
                duration,
                pollCount,
                operation: 'WAIT_POD_READY_SUCCESS'
              },
              `[K8s] Pod ${podName} is ready after ${duration}ms (${pollCount} polls)`
            );
            return true;
          } else {
            const notReadyContainers = containerStatuses
              .filter((cs) => !cs.ready)
              .map((cs) => cs.name);
            logger.debug(
              { podName, notReadyContainers, operation: 'WAIT_POD_CONTAINERS_NOT_READY' },
              `[K8s] Pod ${podName} running but containers not ready: ${notReadyContainers.join(', ')}`
            );
          }
        } else if (phase === 'Failed') {
          const reason = pod.status?.conditions?.find(c => c.type === 'Ready')?.reason;
          logger.error(
            { podName, phase, reason, elapsed: Date.now() - startTime, operation: 'WAIT_POD_FAILED' },
            `[K8s] Pod ${podName} entered Failed state: ${reason || 'unknown reason'}`
          );
          return false;
        } else if (phase === 'Unknown') {
          logger.warn(
            { podName, phase, elapsed: Date.now() - startTime, operation: 'WAIT_POD_UNKNOWN' },
            `[K8s] Pod ${podName} in Unknown state`
          );
          return false;
        }
      } catch (err) {
        // Pod might not exist yet
        logger.debug(
          { podName, pollCount, elapsed: Date.now() - startTime, operation: 'WAIT_POD_NOT_FOUND' },
          `[K8s] Pod ${podName} not found yet (poll ${pollCount})`
        );
      }

      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const totalDuration = Date.now() - startTime;
    logger.warn(
      {
        podName,
        namespace,
        totalDuration,
        timeoutMs,
        pollCount,
        lastPhase,
        operation: 'WAIT_POD_TIMEOUT'
      },
      `[K8s] Timeout waiting for pod ${podName} to become ready (last phase: ${lastPhase})`
    );

    return false;
  }

  async waitForPodCompletion(
    podName: string,
    namespace: string = config.k8s.namespace,
    timeoutMs: number = 60000
  ): Promise<{ success: boolean; phase: string }> {
    const startTime = Date.now();
    let pollCount = 0;
    let lastPhase = '';

    logger.debug(
      { podName, namespace, timeoutMs, operation: 'WAIT_POD_COMPLETE_START' },
      `[K8s] Waiting for pod ${podName} to complete (timeout: ${timeoutMs}ms)`
    );

    while (Date.now() - startTime < timeoutMs) {
      pollCount++;
      try {
        const pod = await this.getPod(podName, namespace);
        const phase = pod.status?.phase || 'Unknown';

        if (phase !== lastPhase) {
          logger.debug(
            {
              podName,
              phase,
              previousPhase: lastPhase,
              pollCount,
              elapsed: Date.now() - startTime,
              operation: 'WAIT_COMPLETE_PHASE_CHANGE'
            },
            `[K8s] Pod ${podName} phase: ${lastPhase || 'none'} -> ${phase}`
          );
          lastPhase = phase;
        }

        if (phase === 'Succeeded') {
          const duration = Date.now() - startTime;
          logger.info(
            { podName, duration, pollCount, operation: 'WAIT_POD_COMPLETE_SUCCESS' },
            `[K8s] Pod ${podName} completed successfully after ${duration}ms`
          );
          return { success: true, phase };
        } else if (phase === 'Failed') {
          const exitCode = pod.status?.containerStatuses?.[0]?.state?.terminated?.exitCode;
          const reason = pod.status?.containerStatuses?.[0]?.state?.terminated?.reason;
          logger.error(
            {
              podName,
              exitCode,
              reason,
              elapsed: Date.now() - startTime,
              operation: 'WAIT_POD_COMPLETE_FAILED'
            },
            `[K8s] Pod ${podName} failed with exit code ${exitCode}: ${reason}`
          );
          return { success: false, phase };
        }
      } catch (err) {
        logger.error(
          { err, podName, pollCount, operation: 'WAIT_COMPLETE_ERROR' },
          `[K8s] Error checking pod ${podName} status`
        );
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    logger.warn(
      {
        podName,
        timeoutMs,
        pollCount,
        lastPhase,
        operation: 'WAIT_POD_COMPLETE_TIMEOUT'
      },
      `[K8s] Timeout waiting for pod ${podName} completion (last phase: ${lastPhase})`
    );

    return { success: false, phase: 'Timeout' };
  }
}

// Singleton instance
export const k8sClient = new K8sClient();
