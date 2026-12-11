// Log Analytics workspace for container logs, platform logs, and Key Vault audit events.

@description('Workspace name.')
param name string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

@description('Days to keep logs.')
@minValue(30)
@maxValue(730)
param retentionInDays int

resource workspace 'Microsoft.OperationalInsights/workspaces@2025-02-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: retentionInDays
    features: {
      // Entra ID only: no shared keys exist to leak. Diagnostic settings do not need them.
      disableLocalAuth: true
      enableLogAccessUsingOnlyResourcePermissions: true
    }
  }
}

output id string = workspace.id
output name string = workspace.name
output customerId string = workspace.properties.customerId
