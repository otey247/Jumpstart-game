// Container Apps environment: workload profiles (Consumption), external ingress, injected into the apps subnet.
// Logs go to Log Analytics through a diagnostic setting (destination azure-monitor), into the ContainerAppConsoleLogs
// and ContainerAppSystemLogs tables.

@description('Environment name.')
param name string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

@description('Delegated subnet for the environment.')
param subnetId string

@description('Log Analytics workspace for container and platform logs.')
param workspaceId string

@description('Also send ingress HTTP request logs (ContainerAppHTTPLogs). They record client IPs and full request paths, including the sign-in callback query string, so they are off by default.')
param enableHttpLogs bool

resource environment 'Microsoft.App/managedEnvironments@2025-07-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'azure-monitor'
    }
    vnetConfiguration: {
      infrastructureSubnetId: subnetId
      internal: false
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
    // TLS between the ingress proxy and the app inside the environment, so workshop content and cookies never cross
    // the network in plain text. It adds some latency under high load, which does not matter at this size.
    peerTrafficConfiguration: {
      encryption: {
        enabled: true
      }
    }
    zoneRedundant: false
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'to-log-analytics'
  scope: environment
  properties: {
    workspaceId: workspaceId
    logs: enableHttpLogs
      ? [
          {
            categoryGroup: 'allLogs'
            enabled: true
          }
        ]
      : [
          {
            category: 'ContainerAppConsoleLogs'
            enabled: true
          }
          {
            category: 'ContainerAppSystemLogs'
            enabled: true
          }
        ]
  }
}

output id string = environment.id
output name string = environment.name
output defaultDomain string = environment.properties.defaultDomain
output staticIp string = environment.properties.staticIp
output customDomainVerificationId string = environment.properties.?customDomainConfiguration.?customDomainVerificationId ?? ''
