import { finished } from 'node:stream/promises';
import { BinaryResult } from './binary-result.js';
import { httpError } from './binding.js';
import { requestNetworkInfo } from '../network/http-request.js';
import { isDefaultLocalNetwork } from '../users/network.js';
import type { RoutePublicContext, RouteRegistrar } from './route-contracts.js';
import type { NetworkService } from '../network/network-service.js';
import type { LifecycleControl } from '../system/lifecycle.js';

export function lifecycleResponse(reservation: ReturnType<LifecycleControl['admit']>,
  { durable = false, operationId }: { durable?: boolean; operationId?: string } = {}) {
  return new BinaryResult(async (_request, response) => {
    try {
      const completed = finished(response, { cleanup: true });
      if (operationId) response.setHeader('X-MediaManager-Restore', operationId);
      response.statusCode = 204; response.end();
      await completed;
      reservation.commit();
    } finally {
      // A persisted restore request must also run if its client disconnects.
      if (durable) reservation.commit();
      reservation.cancel();
    }
  });
}

interface SystemLifecycleServices {
  network?: Pick<NetworkService, 'getRequestInfo' | 'isInLocalNetwork'>;
  authentication?: { isLocalNetwork?: (address: string | null) => boolean };
  systemLifecycle?: Pick<LifecycleControl, 'admit'>;
}

export function registerSystemLifecycleRoutes(add: RouteRegistrar, services: SystemLifecycleServices) {
  const local = ({ request }: RoutePublicContext) => {
    const info = services.network?.getRequestInfo(request) ?? requestNetworkInfo(request);
    return info.remoteEndPoint != null && (services.network
      ? services.network.isInLocalNetwork(info.remoteEndPoint)
      : (services.authentication?.isLocalNetwork ?? isDefaultLocalNetwork)(info.remoteEndPoint));
  };
  for (const [path, action] of [['Restart', 'restart'], ['Shutdown', 'shutdown']] as const) {
    add('POST', '/System/' + path, () => {
      if (!services.systemLifecycle) throw httpError(503, 'The application has no lifecycle owner.');
      return lifecycleResponse(services.systemLifecycle.admit(action));
    }, { policy: 'RequiresElevation', ...(action === 'restart' && { public: local }) });
  }
}
