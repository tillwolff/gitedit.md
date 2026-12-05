# Backend services

The API is a set of stateless services behind the gateway. Each service
owns its tables and publishes events to the event bus.

## Scaling

Workers pull jobs from the queue. We size the pool with:

$$
\text{throughput} = \frac{N_{\text{workers}} \cdot c}{t_{\text{job}}}
$$

where $c$ is the number of jobs a worker runs in parallel.

Keep $p_{95}$ latency below $250\,\text{ms}$ for all public endpoints.

| Service | Owner | Replicas | Regions |
| --- | --- | --- | --- |
| api | @platform-team | 4 | eu-west |
| billing | @billing-team | 2 | eu-west |
| search | @search-team | 2 | eu-west, us-east |
| worker | @platform-team | 8 | eu-west, us-east |

Billing scales automatically since September.
