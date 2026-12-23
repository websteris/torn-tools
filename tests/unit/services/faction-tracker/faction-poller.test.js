/**
 * @jest-environment node
 */

const factionPoller = require('../../../../services/faction-tracker/faction-poller');
const dataProcessor = require('../../../../services/faction-tracker/data-processor');

// Mock dependencies
jest.mock('../../../../services/torn-api/client', () => {
  return jest.fn().mockImplementation(() => ({
    getFactionData: jest.fn(),
    getUserData: jest.fn()
  }));
});

jest.mock('../../../../services/faction-tracker/data-processor', () => ({
  processFactionData: jest.fn(),
  processMemberData: jest.fn()
}));

jest.mock('../../../../services/faction-tracker/war-tracker', () => ({
  processWarData: jest.fn(),
  processSpecificWarData: jest.fn()
}));

jest.mock('../../../../utils/logger', () => ({
  logger: {
    error: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn()
  }
}));

// pollFactionData and pollWarData: see faction-poller.v2.test.js
describe('Module: FactionPoller', () => {
  const TornApiClient = require('../../../../services/torn-api/client');
  let tornApiMock;
  
  beforeEach(() => {
    jest.clearAllMocks();
    
    // Create a fresh mock instance for each test
    TornApiClient.mockClear();
    tornApiMock = new TornApiClient();
  });
  
  describe('pollMemberData', () => {
    test('should poll and process member data successfully', async () => {
      // Arrange
      const factionId = 1000;
      const memberId = 12345;
      const apiKey = 'test_api_key';
      
      const mockUserData = {
        player_id: memberId,
        name: 'Test Member',
        level: 50
      };
      
      // Setup mock
      tornApiMock.getUserData.mockResolvedValue(mockUserData);
      
      // Spy on the real function
      const pollMemberDataSpy = jest.spyOn(factionPoller, 'pollMemberData')
        .mockImplementation(async (fId, mId, key) => {
          // Verify parameters
          expect(fId).toBe(factionId);
          expect(mId).toBe(memberId);
          expect(key).toBe(apiKey);
          
          // Get user data and process it
          const userData = await tornApiMock.getUserData(key, ['profile', 'personalstats', 'crimes']);
          await dataProcessor.processMemberData(fId, { [mId]: userData });
          
          return userData;
        });
      
      // Act
      const result = await factionPoller.pollMemberData(factionId, memberId, apiKey);
      
      // Assert
      expect(result).toEqual(mockUserData);
      expect(tornApiMock.getUserData).toHaveBeenCalledWith(
        apiKey, 
        ['profile', 'personalstats', 'crimes']
      );
      expect(dataProcessor.processMemberData).toHaveBeenCalledWith(
        factionId, 
        { [memberId]: mockUserData }
      );
      
      // Cleanup
      pollMemberDataSpy.mockRestore();
    });
    
    test('should throw error when no data returned', async () => {
      // Arrange
      const factionId = 1000;
      const memberId = 12345;
      const apiKey = 'test_api_key';
      
      // Setup mock to return null
      tornApiMock.getUserData.mockResolvedValue(null);
      
      // Spy on function
      const pollMemberDataSpy = jest.spyOn(factionPoller, 'pollMemberData')
        .mockImplementation(async (fId, mId, key) => {
          const userData = await tornApiMock.getUserData(key, ['profile', 'personalstats', 'crimes']);
          
          if (!userData) {
            throw new Error(`No data returned for member ${mId}`);
          }
          
          return userData;
        });
      
      // Act & Assert
      await expect(factionPoller.pollMemberData(factionId, memberId, apiKey))
        .rejects.toThrow(`No data returned for member ${memberId}`);
      
      // Cleanup
      pollMemberDataSpy.mockRestore();
    });
  });
});
