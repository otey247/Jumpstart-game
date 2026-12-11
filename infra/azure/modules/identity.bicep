// User-assigned managed identity for the container app. It pulls images (AcrPull, granted in registry.bicep) and
// reads secrets (Key Vault Secrets User, granted in keyvault.bicep). It has no other access.

@description('Identity name.')
param name string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: name
  location: location
  tags: tags
}

output id string = identity.id
output principalId string = identity.properties.principalId
output clientId string = identity.properties.clientId
