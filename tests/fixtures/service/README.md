# example-service

A small service folder for the kit's tests. It holds the files a service made with the kit has, with
made-up names and placeholder ids, and nothing that runs.

## Deploying for the first time

### Manual secrets

- `CONTRACT_READ_KEY`: the bearer key `GET /contract` takes. `wrangler secret put CONTRACT_READ_KEY --name <Worker name>`

## CI

The workflows run the service's own checks.
