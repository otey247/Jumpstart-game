// The Ground Truth live container app: one replica, external HTTPS ingress with WebSockets, health probes, secrets
// from Key Vault through the app's managed identity, and an optional custom domain with a managed certificate.

@description('Container app name.')
param name string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

@description('Container Apps environment name.')
param environmentName string

@description('Container Apps environment default domain, for the default host name.')
param environmentDefaultDomain string

@description('User-assigned identity that pulls the image and reads Key Vault secrets.')
param identityId string

@description('Registry login server, such as myregistry.azurecr.io.')
param registryLoginServer string

@description('Image repository in the registry.')
param imageRepository string

@description('Image tag to run.')
param imageTag string

@description('Key Vault URI, ending in a slash.')
param keyVaultUri string

@description('Public host name. Empty uses the default Container Apps host name.')
param customDomain string

@description('How the managed certificate proves domain control: CNAME for a subdomain, HTTP for an apex domain.')
@allowed([
  'CNAME'
  'HTTP'
  'TXT'
])
param customDomainValidation string

@description('vCPU for the container.')
param cpu string

@description('Memory for the container, twice the vCPU in GiB.')
param memory string

@description('Heap limit for Node.js in MiB, below the container\'s memory.')
param heapLimitMiB int

@description('OIDC issuer URL.')
param oidcIssuer string

@description('OIDC client ID.')
param oidcClientId string

@description('OIDC scopes.')
param oidcScopes string

@description('Comma list of email domains allowed to sign in as staff.')
param oidcAllowedEmailDomains string

@description('Comma list of allowed Entra tenant IDs. Empty turns the check off.')
param oidcAllowedTenantIds string

@description('Comma list of administrator emails.')
param adminEmails string

@description('Days after the workshop date before its data is deleted.')
param retentionDays int

@description('Default join-code lifetime in hours.')
param codeTtlHours int

@description('pino log level.')
param logLevel string

@description('Pass APP_SECRET_PREVIOUS from the app-secret-previous secret, during an APP_SECRET rotation.')
param appSecretPreviousEnabled bool

@description('Extra tags for the container app only, such as the deploy fingerprint.')
param appTags { *: string }

var targetPort = 8080
var hostName = empty(customDomain) ? '${name}.${environmentDefaultDomain}' : customDomain
var appOrigin = 'https://${hostName}'

// Versionless Key Vault references: Container Apps picks up a new secret version within 30 minutes and restarts the
// revisions that use it.
var secretNames = concat(
  [
    'database-url'
    'app-secret'
    'oidc-client-secret'
  ],
  appSecretPreviousEnabled ? ['app-secret-previous'] : []
)

// Every variable in docs/architecture.md (Configuration), and Node's heap limit. Optional values that are empty are left
// out, which the server treats as unset.
var env = concat(
  [
    {
      // Running out of heap stops the process with exit code 134 and "JavaScript heap out of memory" on stderr, before
      // the container's memory limit kills it (exit code 137) with nothing logged.
      name: 'NODE_OPTIONS'
      value: '--max-old-space-size=${heapLimitMiB}'
    }
    {
      name: 'NODE_ENV'
      value: 'production'
    }
    {
      name: 'HOST'
      value: '0.0.0.0'
    }
    {
      name: 'PORT'
      value: string(targetPort)
    }
    {
      name: 'APP_ORIGIN'
      value: appOrigin
    }
    {
      // Container Apps ingress terminates TLS, sets X-Forwarded-Proto, and appends the client address to
      // X-Forwarded-For. Only that last address comes from the platform (docs/security.md, "Rate limits").
      name: 'TRUST_PROXY'
      value: 'true'
    }
    {
      name: 'DATABASE_URL'
      secretRef: 'database-url'
    }
    {
      name: 'DATABASE_SSL'
      value: 'require'
    }
    {
      name: 'APP_SECRET'
      secretRef: 'app-secret'
    }
    {
      name: 'AUTH_MODE'
      value: 'oidc'
    }
    {
      name: 'OIDC_ISSUER'
      value: oidcIssuer
    }
    {
      name: 'OIDC_CLIENT_ID'
      value: oidcClientId
    }
    {
      name: 'OIDC_CLIENT_SECRET'
      secretRef: 'oidc-client-secret'
    }
    {
      name: 'OIDC_SCOPES'
      value: oidcScopes
    }
    {
      name: 'OIDC_ALLOWED_EMAIL_DOMAINS'
      value: oidcAllowedEmailDomains
    }
    {
      name: 'RETENTION_DAYS'
      value: string(retentionDays)
    }
    {
      name: 'CODE_TTL_HOURS'
      value: string(codeTtlHours)
    }
    {
      name: 'LOG_LEVEL'
      value: logLevel
    }
    {
      // Where the Dockerfile puts the web build.
      name: 'WEB_DIST'
      value: '/app/apps/web/dist'
    }
  ],
  empty(oidcAllowedTenantIds)
    ? []
    : [
        {
          name: 'OIDC_ALLOWED_TENANT_IDS'
          value: oidcAllowedTenantIds
        }
      ],
  empty(adminEmails)
    ? []
    : [
        {
          name: 'ADMIN_EMAILS'
          value: adminEmails
        }
      ],
  appSecretPreviousEnabled
    ? [
        {
          name: 'APP_SECRET_PREVIOUS'
          secretRef: 'app-secret-previous'
        }
      ]
    : []
)

resource environment 'Microsoft.App/managedEnvironments@2025-07-01' existing = {
  name: environmentName
}

resource app 'Microsoft.App/containerApps@2025-07-01' = {
  name: name
  location: location
  tags: union(tags, appTags)
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      // One active revision. A new revision takes traffic only after its startup and readiness probes pass; the
      // previous one keeps serving until then and stays available for rollback.
      activeRevisionsMode: 'Single'
      maxInactiveRevisions: 20
      ingress: {
        external: true
        targetPort: targetPort
        // HTTP/1.1 and HTTP/2, including WebSocket upgrades for /collab.
        transport: 'auto'
        // Plain HTTP is redirected to HTTPS.
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
        // Auto binds the environment's managed certificate for this host name once it is issued.
        customDomains: empty(customDomain)
          ? []
          : [
              {
                name: customDomain
                bindingType: 'Auto'
              }
            ]
      }
      registries: [
        {
          server: registryLoginServer
          identity: identityId
        }
      ]
      secrets: [
        for secretName in secretNames: {
          name: secretName
          keyVaultUrl: '${keyVaultUri}secrets/${secretName}'
          identity: identityId
        }
      ]
    }
    template: {
      // SIGTERM, then up to 30 seconds: the server flushes pending document stores and exits within 25.
      terminationGracePeriodSeconds: 30
      containers: [
        {
          name: 'app'
          image: '${registryLoginServer}/${imageRepository}:${imageTag}'
          resources: {
            cpu: json(cpu)
            memory: memory
          }
          env: env
          probes: [
            {
              // Up to about 100 seconds for migrations and start-up before the container is restarted. The server
              // listens only after migrations finish, so this window bounds migration time. failureThreshold is
              // already at the platform maximum (10); for a longer window raise periodSeconds (up to 240).
              type: 'Startup'
              httpGet: {
                path: '/healthz'
                port: targetPort
                scheme: 'HTTP'
              }
              initialDelaySeconds: 3
              periodSeconds: 10
              timeoutSeconds: 3
              failureThreshold: 10
            }
            {
              // The process answers. Restart after about 45 seconds without an answer.
              type: 'Liveness'
              httpGet: {
                path: '/healthz'
                port: targetPort
                scheme: 'HTTP'
              }
              periodSeconds: 15
              timeoutSeconds: 5
              failureThreshold: 3
            }
            {
              // The server takes requests: /servingz answers without the database, and 503 from the moment the
              // server is told to stop. Failing takes the replica out of the ingress, and it is the only one, so
              // this probe must not use /readyz: that asks the database, and a database outage would turn every
              // answer into the ingress's own 503, the page that tells people to wait included
              // (infra/azure/check-probes.mjs checks the compiled template).
              type: 'Readiness'
              httpGet: {
                path: '/servingz'
                port: targetPort
                scheme: 'HTTP'
              }
              periodSeconds: 10
              timeoutSeconds: 5
              failureThreshold: 3
              successThreshold: 1
            }
          ]
        }
      ]
      // Exactly one replica. Realtime document state, the session cache, and awareness live in this process, and
      // clients of one workshop must reach the same process. Scaling out needs the Hocuspocus Redis extension and
      // sticky sessions first (docs/operations.md, "Scaling beyond one replica").
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}

// Issued by the platform once DNS points at the app (docs/operations.md, "DNS and custom domain").
resource certificate 'Microsoft.App/managedEnvironments/managedCertificates@2025-07-01' = if (!empty(customDomain)) {
  parent: environment
  name: 'mc-${take(replace(customDomain, '.', '-'), 40)}-${take(uniqueString(customDomain), 6)}'
  location: location
  tags: tags
  properties: {
    subjectName: customDomain
    domainControlValidation: customDomainValidation
  }
  dependsOn: [
    app
  ]
}

output id string = app.id
output name string = app.name
output fqdn string = app.properties.configuration.ingress.fqdn
output appOrigin string = appOrigin
