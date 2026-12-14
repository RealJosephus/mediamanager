// Expose Prometheus text format without retaining request paths, tokens or device names.
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, Infinity];

export class HttpMetrics {
  readonly #started = (Date.now() / 1000) - process.uptime();
  readonly #completed = new Map<string, number>();
  readonly #buckets = bounds.map(() => 0);
  #seconds = 0;
  #active = 0;

  begin(method?: string) {
    const verb = method && methods.has(method) ? method : 'OTHER';
    const start = performance.now();
    this.#active++;
    return (status: number) => {
      this.#active--;
      const key = `method="${verb}",code="${status}"`;
      this.#completed.set(key, (this.#completed.get(key) ?? 0) + 1);
      const seconds = (performance.now() - start) / 1000;
      this.#seconds += seconds;
      for (const [index, bound] of bounds.entries()) if (seconds <= bound) this.#buckets[index]++;
    };
  }

  render() {
    const cpu = process.cpuUsage();
    return [
      '# HELP http_requests_in_progress Requests currently being served.',
      '# TYPE http_requests_in_progress gauge',
      `http_requests_in_progress ${this.#active}`,
      '# HELP http_requests_received_total Completed HTTP requests by method and response code.',
      '# TYPE http_requests_received_total counter',
      ...Array.from(this.#completed, ([labels, count]) => `http_requests_received_total{${labels}} ${count}`),
      '# HELP http_request_duration_seconds Elapsed time until response completion or disconnection.',
      '# TYPE http_request_duration_seconds histogram',
      ...bounds.map((bound, i) => `http_request_duration_seconds_bucket{le="${bound === Infinity ? '+Inf' : bound}"} ${this.#buckets[i]}`),
      `http_request_duration_seconds_sum ${this.#seconds}`,
      `http_request_duration_seconds_count ${this.#buckets.at(-1)}`,
      '# HELP process_start_time_seconds Start time of this process in Unix time.',
      '# TYPE process_start_time_seconds gauge',
      `process_start_time_seconds ${this.#started}`,
      '# HELP process_cpu_seconds_total Total user and system CPU time.',
      '# TYPE process_cpu_seconds_total counter',
      `process_cpu_seconds_total ${(cpu.user + cpu.system) / 1e6}`,
      '# HELP process_resident_memory_bytes Resident memory of this process.',
      '# TYPE process_resident_memory_bytes gauge',
      `process_resident_memory_bytes ${process.memoryUsage.rss()}`,
      '',
    ].join('\n');
  }
}
