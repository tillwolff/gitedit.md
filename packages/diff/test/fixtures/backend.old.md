# Backend services

The API is a set of stateless services behind the gateway. Each service
owns its tables and publishes events to the queue.

## Scaling

Workers pull jobs from the queue. We size the pool with:

$$
\text{throughput} = \frac{N_{\text{workers}}}{t_{\text{job}}}
$$

Keep $p_{95}$ latency below $300\,\text{ms}$ for all public endpoints.

| Service | Owner | Replicas | Regions |
| --- | --- | --- | --- |
| api | @platform-team | 3 | eu-west |
| billing | @payments | 2 | eu-west |
| legacy-cron | @platform-team | 1 | eu-west |
| worker | @platform-team | 6 | eu-west |

Scale billing manually before month-end runs.
