FROM node:18-alpine

# Install Icarus Verilog compiler and build dependencies
RUN apk add --no-cache iverilog g++ make

# Set working directory
WORKDIR /app

# Copy package.json and install dependencies
COPY package.json ./
RUN npm install

# Copy application files
COPY . .

# Expose the server port
EXPOSE 3000

# Start the application
CMD ["npm", "start"]
