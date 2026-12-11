// Virtual network with two delegated subnets: one for the Container Apps environment, one for PostgreSQL.
//
// Subnets are private (no default outbound access). The Container Apps environment has its own egress through the
// public IP in its managed resource group; PostgreSQL reaches Azure Storage for WAL archiving through the
// Microsoft.Storage service endpoint, which is declared here so a redeployment never removes it.

@description('Virtual network name.')
param name string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

@description('Address space of the virtual network.')
param addressPrefix string

@description('Subnet for the Container Apps environment (workload profiles: /27 or larger).')
param appsSubnetPrefix string

@description('Subnet for PostgreSQL Flexible Server (/28 or larger). It cannot be resized once the server exists.')
param postgresSubnetPrefix string

@description('Name of the network security group for the apps subnet.')
param appsNsgName string

@description('Name of the network security group for the PostgreSQL subnet.')
param postgresNsgName string

// Inbound app traffic arrives through the environment's public endpoint, not this subnet, so the default rules are
// enough. The group exists so rules and flow logs can be added without redeploying the subnet.
resource appsNsg 'Microsoft.Network/networkSecurityGroups@2025-01-01' = {
  name: appsNsgName
  location: location
  tags: tags
  properties: {
    securityRules: []
  }
}

// Only the apps subnet reaches PostgreSQL. Traffic inside the PostgreSQL subnet stays open for high availability.
resource postgresNsg 'Microsoft.Network/networkSecurityGroups@2025-01-01' = {
  name: postgresNsgName
  location: location
  tags: tags
  properties: {
    securityRules: [
      {
        name: 'allow-postgres-from-apps'
        properties: {
          priority: 100
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: appsSubnetPrefix
          sourcePortRange: '*'
          destinationAddressPrefix: postgresSubnetPrefix
          destinationPortRange: '5432'
        }
      }
      {
        name: 'allow-within-postgres-subnet'
        properties: {
          priority: 110
          direction: 'Inbound'
          access: 'Allow'
          protocol: '*'
          sourceAddressPrefix: postgresSubnetPrefix
          sourcePortRange: '*'
          destinationAddressPrefix: postgresSubnetPrefix
          destinationPortRange: '*'
        }
      }
      {
        name: 'deny-other-vnet-inbound'
        properties: {
          priority: 4000
          direction: 'Inbound'
          access: 'Deny'
          protocol: '*'
          sourceAddressPrefix: 'VirtualNetwork'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
        }
      }
    ]
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2025-01-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    addressSpace: {
      addressPrefixes: [
        addressPrefix
      ]
    }
    subnets: [
      {
        name: 'snet-apps'
        properties: {
          addressPrefix: appsSubnetPrefix
          defaultOutboundAccess: false
          networkSecurityGroup: {
            id: appsNsg.id
          }
          delegations: [
            {
              name: 'container-apps'
              properties: {
                serviceName: 'Microsoft.App/environments'
              }
            }
          ]
        }
      }
      {
        name: 'snet-postgres'
        properties: {
          addressPrefix: postgresSubnetPrefix
          defaultOutboundAccess: false
          networkSecurityGroup: {
            id: postgresNsg.id
          }
          serviceEndpoints: [
            {
              service: 'Microsoft.Storage'
            }
          ]
          delegations: [
            {
              name: 'postgres-flexible-server'
              properties: {
                serviceName: 'Microsoft.DBforPostgreSQL/flexibleServers'
              }
            }
          ]
        }
      }
    ]
  }
}

output vnetId string = vnet.id
output appsSubnetId string = vnet.properties.subnets[0].id
output postgresSubnetId string = vnet.properties.subnets[1].id
